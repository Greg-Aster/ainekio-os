/**
 * Microphone & Voice Activity Detection (VAD) Composable
 * Handles voice input, speech-to-text, and auto-send functionality.
 *
 * Uses two active STT paths:
 * - Mobile (React Native WebView): Native device speech recognition via bridge
 * - Desktop / Web: MediaRecorder + VAD uploading audio to /api/stt (Whisper)
 */

import { writable, get } from 'svelte/store';
import { calculateVoiceVolume } from '../utils/audio-utils.js';
import { apiFetch } from '../api-config';

/**
 * Detect if running inside React Native WebView.
 * React Native injects window.ReactNativeWebView when running in a WebView.
 */
function isRunningInReactNativeWebView(): boolean {
  return typeof window !== 'undefined' && !!(window as any).ReactNativeWebView;
}

/**
 * Send message to React Native app (when running in WebView).
 */
function postToReactNative(message: object): void {
  if (isRunningInReactNativeWebView()) {
    (window as any).ReactNativeWebView.postMessage(JSON.stringify(message));
  }
}

interface UseMicrophoneOptions {
  /**
   * Callback to get TTS playing state (prevents recording LLM's voice)
   */
  getTTSPlaying: () => boolean;

  /**
   * Callback when transcript is ready
   */
  onTranscript: (transcript: string) => void;

  /**
   * Callback when system message should be shown (e.g., Whisper loading)
   */
  onSystemMessage: (message: string) => void;

  /**
   * Component mounted flag to stop VAD loop on unmount
   */
  isComponentMounted: () => boolean;
}

/**
 * Signal user activity to prevent background agents from triggering.
 * Called when mic input is detected to prevent curator/organizer from
 * stealing VRAM while user is actively using voice input.
 */
function signalMicActivity(): void {
  apiFetch('/api/activity-ping', { method: 'POST' }).catch(() => {
    // Silently ignore errors - activity tracking is best-effort
  });
}

function selectRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) return 'audio/webm;codecs=opus';
  if (MediaRecorder.isTypeSupported('audio/webm')) return 'audio/webm';
  if (MediaRecorder.isTypeSupported('audio/mp4')) return 'audio/mp4';
  return '';
}

/**
 * Microphone & VAD Composable
 */
export function useMicrophone(options: UseMicrophoneOptions) {
  const { getTTSPlaying, onTranscript, onSystemMessage, isComponentMounted } = options;

  // Lifecycle & timer tracking
  let cleanedUp = false;
  let micLifecycleToken = 0;
  let micStartInProgress = false;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeSttControllers = new Set<AbortController>();

  function scheduleTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      if (cleanedUp || !isComponentMounted()) return;
      callback();
    }, delayMs);
    activeTimers.add(id);
    return id;
  }

  function clearTrackedTimer(id: ReturnType<typeof setTimeout> | null): null {
    if (id !== null) {
      clearTimeout(id);
      activeTimers.delete(id);
    }
    return null;
  }

  function clearAllTimers(): void {
    for (const id of activeTimers) {
      clearTimeout(id);
    }
    activeTimers.clear();
    micSilenceTimer = null;
    conversationModeTimer = null;
    conversationRestartTimer = null;
  }

  function safeOnTranscript(transcript: string): void {
    if (cleanedUp || !isComponentMounted()) return;
    onTranscript(transcript);
  }

  function safeOnSystemMessage(message: string): void {
    if (cleanedUp || !isComponentMounted()) return;
    onSystemMessage(message);
  }

  // Whisper / MediaRecorder state
  type WhisperCapture = {
    recorder: MediaRecorder;
    chunks: BlobPart[];
    startedAt: number | null;
    contentType: string;
    queryFormat: 'webm' | 'wav' | 'mp3';
  };
  let micStream: MediaStream | null = null;
  let micCapture: WhisperCapture | null = null;
  let micAnalyser: AnalyserNode | null = null;
  let micAudioCtx: AudioContext | null = null;
  let micSilenceTimer: ReturnType<typeof setTimeout> | null = null;
  let micSpeaking = false;
  let micSilenceTimerStarted = false;
  let vadRafId: number | null = null;
  let vadLoopGeneration = 0;

  // VAD settings (loaded from user profile) - used for desktop/Whisper mode
  let MIC_VOICE_THRESHOLD = 12; // Sensitivity 0-100
  let MIC_SILENCE_DELAY = 1400; // 1.4 seconds of silence before auto-stop (conversational pace)
  let MIC_MIN_DURATION = 500; // Don't send if recording is less than 500ms

  // Mobile conversation mode settings
  const CONVERSATION_RESTART_COOLDOWN = 1200; // Wait after TTS before restarting mobile speech
  const CONVERSATION_TIMEOUT = 30000; // Inactivity timeout (30s)

  type ConversationState = 'IDLE' | 'READY' | 'LISTENING' | 'PROCESSING' | 'SPEAKING' | 'COOLDOWN';
  let conversationModeActive = false;
  let conversationModeTimer: ReturnType<typeof setTimeout> | null = null;
  let conversationRestartTimer: ReturnType<typeof setTimeout> | null = null;
  let conversationState: ConversationState = 'IDLE';
  let conversationLastRecognitionEnd = 0;
  let conversationGotTranscript = false;

  // Svelte stores for reactive state
  const isRecording = writable(false);
  const isContinuousMode = writable(false);
  const isNativeMode = writable(false); // Active during mobile React Native speech recognition
  const interimTranscript = writable(''); // Real-time transcript preview (mobile native)
  const isConversationMode = writable(false); // Conversation mode active (mobile native)

  // Mobile (React Native) speech recognition state
  let isMobileDevice = isRunningInReactNativeWebView();
  let mobileSpeechActive = false;
  let mobileMessageHandler: ((event: MessageEvent) => void) | null = null;

  // Media Session state
  let mediaSessionEnabled = false;
  let mediaSessionSilentAudio: HTMLAudioElement | null = null;

  function cancelMicVADLoop(): void {
    vadLoopGeneration += 1;
    if (vadRafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(vadRafId);
      }
      vadRafId = null;
    }
  }

  function setConversationState(newState: ConversationState): void {
    conversationState = newState;
  }

  function isTrustedMobileMessageEvent(event: MessageEvent): boolean {
    const expectedOrigin = typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : '';
    if (typeof event.origin === 'string' && event.origin !== '' && event.origin !== expectedOrigin) {
      return false;
    }
    if (event.source != null && typeof window !== 'undefined' && event.source !== window) {
      return false;
    }
    return true;
  }

  /**
   * Set up message listener for React Native bridge communication.
   */
  function setupMobileMessageListener(): void {
    if (!isMobileDevice || mobileMessageHandler || cleanedUp) return;

    console.log('[useMicrophone] Setting up mobile speech recognition bridge');

    mobileMessageHandler = (event: MessageEvent) => {
      if (cleanedUp || !isComponentMounted()) return;
      if (!isTrustedMobileMessageEvent(event)) return;

      try {
        const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (!data || typeof data !== 'object' || !data.type) return;

        switch (data.type) {
          case 'speech-start':
            console.log('[useMicrophone] Mobile: speech started');
            isRecording.set(true);
            isNativeMode.set(true);
            mobileSpeechActive = true;
            if (conversationModeActive) setConversationState('LISTENING');
            signalMicActivity();
            break;

          case 'speech-end':
            console.log('[useMicrophone] Mobile: speech ended');
            mobileSpeechActive = false;
            // Don't set isRecording to false yet - wait for final result
            break;

          case 'speech-result': {
            const transcript = typeof data.transcript === 'string' ? data.transcript : '';
            const isFinal = data.isFinal !== false;

            if (isFinal) {
              console.log('[useMicrophone] Mobile: final transcript:', transcript);
              isRecording.set(false);
              isNativeMode.set(false);
              mobileSpeechActive = false;
              interimTranscript.set('');

              if (transcript.trim()) {
                conversationGotTranscript = true;
                safeOnTranscript(transcript.trim());
                if (conversationModeActive) {
                  scheduleConversationRestart();
                }
              } else if (conversationModeActive) {
                conversationGotTranscript = false;
                scheduleConversationRestart();
              }
            } else {
              console.log('[useMicrophone] Mobile: interim transcript:', transcript);
              interimTranscript.set(transcript);
            }
            break;
          }

          case 'speech-error': {
            const errorMsg = typeof data.error === 'string' ? data.error : 'Speech recognition error';
            console.error('[useMicrophone] Mobile: speech error:', errorMsg);
            isRecording.set(false);
            isNativeMode.set(false);
            mobileSpeechActive = false;
            interimTranscript.set('');

            if (errorMsg.includes('permission')) {
              safeOnSystemMessage('🎤 Microphone permission denied. Please allow microphone access.');
            } else {
              safeOnSystemMessage(`⚠️ Speech recognition error: ${errorMsg}`);
            }
            break;
          }

          case 'speech-available':
            console.log('[useMicrophone] Mobile: speech available:', data.available, 'platform:', data.platform);
            break;
        }
      } catch {
        // Ignore non-JSON messages or parsing errors
      }
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', mobileMessageHandler);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('message', mobileMessageHandler as EventListener);
    }
  }

  function cleanupMobileMessageListener(): void {
    if (mobileMessageHandler) {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('message', mobileMessageHandler);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('message', mobileMessageHandler as EventListener);
      }
      mobileMessageHandler = null;
    }
  }

  function startMobileSpeech(): void {
    if (!isMobileDevice || cleanedUp || !isComponentMounted()) return;
    console.log('[useMicrophone] Starting mobile speech recognition...');
    postToReactNative({ type: 'speech-start' });
  }

  function stopMobileSpeech(): void {
    if (!isMobileDevice) return;
    console.log('[useMicrophone] Stopping mobile speech recognition...');
    postToReactNative({ type: 'speech-stop' });
    mobileSpeechActive = false;
  }

  function cancelMobileSpeech(): void {
    if (!isMobileDevice) return;
    console.log('[useMicrophone] Cancelling mobile speech recognition...');
    postToReactNative({ type: 'speech-cancel' });
    mobileSpeechActive = false;
    isRecording.set(false);
    isNativeMode.set(false);
    interimTranscript.set('');
  }

  // Initialize mobile bridge immediately if already injected, else check once after mount settle
  if (typeof window !== 'undefined') {
    if (isMobileDevice) {
      setupMobileMessageListener();
      console.log('[useMicrophone] Mobile device detected - using native speech recognition');
    } else {
      scheduleTimer(() => {
        isMobileDevice = isRunningInReactNativeWebView();
        if (isMobileDevice) {
          setupMobileMessageListener();
          console.log('[useMicrophone] Mobile device detected - using native speech recognition');
        }
      }, 100);
    }
  }

  /**
   * Load VAD settings from voice config (reuses pre-fetched settings when provided).
   */
  async function loadVADSettings(prefetchedConfig?: Record<string, any>): Promise<void> {
    try {
      let config = prefetchedConfig;
      if (!config) {
        const response = await apiFetch('/api/voice-settings');
        if (!response.ok) return;
        config = await response.json().catch(() => null);
      }
      if (config && typeof config === 'object' && config.stt?.vad) {
        MIC_VOICE_THRESHOLD = config.stt.vad.voiceThreshold ?? 12;
        MIC_SILENCE_DELAY = config.stt.vad.silenceDelay ?? 5000;
        MIC_MIN_DURATION = config.stt.vad.minDuration ?? 500;
        console.log('[useMicrophone] Loaded VAD settings (desktop):', {
          MIC_VOICE_THRESHOLD,
          MIC_SILENCE_DELAY,
          MIC_MIN_DURATION,
        });
      }
    } catch (error) {
      console.error('[useMicrophone] Failed to load VAD settings:', error);
    }
  }

  function enterConversationMode(): void {
    console.log('[useMicrophone] Entering conversation mode');
    conversationModeActive = true;
    isConversationMode.set(true);
    setConversationState('READY');
    resetConversationTimeout();
  }

  function exitConversationMode(): void {
    console.log('[useMicrophone] Exiting conversation mode');
    conversationModeActive = false;
    isConversationMode.set(false);
    setConversationState('IDLE');
    conversationModeTimer = clearTrackedTimer(conversationModeTimer);
    conversationRestartTimer = clearTrackedTimer(conversationRestartTimer);
  }

  function resetConversationTimeout(): void {
    conversationModeTimer = clearTrackedTimer(conversationModeTimer);
    conversationModeTimer = scheduleTimer(() => {
      console.log('[useMicrophone] Conversation mode timed out');
      exitConversationMode();
    }, CONVERSATION_TIMEOUT);
  }

  /**
   * Schedule restart of mobile speech recognition after TTS finishes.
   * Uses state machine for turn-taking: LISTENING -> PROCESSING -> SPEAKING -> COOLDOWN -> READY -> LISTENING.
   */
  function scheduleConversationRestart(): void {
    if (!conversationModeActive || cleanedUp || !isComponentMounted()) return;

    conversationRestartTimer = clearTrackedTimer(conversationRestartTimer);
    conversationLastRecognitionEnd = Date.now();
    setConversationState('PROCESSING');

    const baseCooldown = Math.max(700, CONVERSATION_RESTART_COOLDOWN);
    const cooldownAfterTTS = conversationGotTranscript ? baseCooldown : baseCooldown + 400;
    const minWaitForLLM = conversationGotTranscript ? 800 : 1100;

    console.log(
      '[useMicrophone] State=PROCESSING, waiting for TTS (minWait=' + minWaitForLLM +
      'ms, cooldown=' + cooldownAfterTTS + 'ms, gotTranscript:', conversationGotTranscript, ')',
    );

    conversationGotTranscript = false;

    const pollStateMachine = () => {
      if (!conversationModeActive || cleanedUp || !isComponentMounted()) {
        setConversationState('IDLE');
        return;
      }

      const timeSinceEnd = Date.now() - conversationLastRecognitionEnd;
      const isTTSPlaying = getTTSPlaying();

      switch (conversationState) {
        case 'PROCESSING':
          if (isTTSPlaying) {
            setConversationState('SPEAKING');
            conversationRestartTimer = scheduleTimer(pollStateMachine, 200);
          } else if (timeSinceEnd < minWaitForLLM) {
            conversationRestartTimer = scheduleTimer(pollStateMachine, 200);
          } else {
            console.log('[useMicrophone] No TTS after', minWaitForLLM, 'ms, going to COOLDOWN');
            setConversationState('COOLDOWN');
            conversationRestartTimer = scheduleTimer(pollStateMachine, 100);
          }
          break;

        case 'SPEAKING':
          if (isTTSPlaying) {
            conversationRestartTimer = scheduleTimer(pollStateMachine, 200);
          } else {
            console.log('[useMicrophone] TTS finished, entering COOLDOWN (' + cooldownAfterTTS + 'ms)');
            setConversationState('COOLDOWN');
            conversationRestartTimer = scheduleTimer(pollStateMachine, cooldownAfterTTS);
          }
          break;

        case 'COOLDOWN':
          if (isTTSPlaying) {
            console.log('[useMicrophone] TTS restarted during cooldown, back to SPEAKING');
            setConversationState('SPEAKING');
            conversationRestartTimer = scheduleTimer(pollStateMachine, 200);
          } else {
            console.log('[useMicrophone] Cooldown complete, restarting mobile speech');
            setConversationState('READY');
            resetConversationTimeout();
            if (isMobileDevice) {
              setConversationState('LISTENING');
              startMobileSpeech();
            }
          }
          break;

        default:
          console.warn('[useMicrophone] Unexpected state in restart loop:', conversationState);
          break;
      }
    };

    conversationRestartTimer = scheduleTimer(pollStateMachine, 100);
  }

  function startConversationMode(): void {
    if (isMobileDevice) {
      console.log('[useMicrophone] Mobile: starting conversation mode with native speech');
      enterConversationMode();
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        navigator.vibrate(100);
      }
      setConversationState('LISTENING');
      startMobileSpeech();
      return;
    }

    if (!get(isContinuousMode)) {
      toggleContinuousMode();
    }
  }

  function stopConversationMode(): void {
    exitConversationMode();
    if (isMobileDevice) {
      stopMobileSpeech();
    }
  }

  /**
   * Toggle conversation mode on/off (for long-press or right-click).
   * On mobile: uses native device speech recognition.
   * On desktop: uses Whisper continuous mode.
   */
  function toggleConversationMode(): void {
    if (isMobileDevice) {
      if (get(isConversationMode) || mobileSpeechActive) {
        console.log('[useMicrophone] Mobile: stopping conversation mode');
        stopConversationMode();
      } else {
        console.log('[useMicrophone] Mobile: starting conversation mode');
        startConversationMode();
      }
      return;
    }

    console.log('[useMicrophone] Desktop long-press/right-click: using Whisper continuous mode');
    toggleContinuousMode();
  }

  /**
   * Start microphone - routes to mobile native bridge or Whisper MediaRecorder.
   */
  async function startMic(_forceContinuous: boolean = false): Promise<void> {
    if (cleanedUp || !isComponentMounted()) return;
    if (get(isRecording)) return;

    if (isMobileDevice) {
      console.log('[useMicrophone] Using mobile native speech recognition');
      startMobileSpeech();
      return;
    }

    console.log('[useMicrophone] Using Whisper backend');
    await startWhisperMic();
  }

  /**
   * Stop microphone - handles mobile native and Whisper modes.
   */
  function stopMic(): void {
    if (isMobileDevice && mobileSpeechActive) {
      stopMobileSpeech();
      return;
    }
    stopWhisperMic();
  }

  function stopWhisperMic(): void {
    if (!get(isRecording)) return;

    console.log('[useMicrophone] Stopping Whisper recording, chunks collected:', micCapture?.chunks.length ?? 0);

    try {
      if (micCapture && micCapture.recorder.state !== 'inactive') {
        micCapture.recorder.stop();
      }
    } catch (e) {
      console.error('[useMicrophone] Error stopping recorder:', e);
    }

    micSilenceTimer = clearTrackedTimer(micSilenceTimer);
    isRecording.set(false);
    micSpeaking = false;
    micSilenceTimerStarted = false;

    // In continuous mode, keep the stream alive for next speech detection
    if (!get(isContinuousMode)) {
      micLifecycleToken += 1;
      cancelMicVADLoop();
      try { micStream?.getTracks().forEach(t => t.stop()); } catch {}
      micStream = null;
      try { micAudioCtx?.close(); } catch {}
      micAudioCtx = null;
      micAnalyser = null;
    }
  }

  function clearWhisperCaptureResources(forceNullOnstop = false): void {
    micLifecycleToken += 1;
    cancelMicVADLoop();
    micSilenceTimer = clearTrackedTimer(micSilenceTimer);

    if (micCapture) {
      if (forceNullOnstop || micCapture.recorder.state !== 'inactive') {
        try {
          micCapture.recorder.ondataavailable = null;
          micCapture.recorder.onstop = null;
        } catch {}
      }
      if (micCapture.recorder.state !== 'inactive') {
        try {
          micCapture.recorder.stop();
        } catch {}
      }
    }
    micCapture = null;
    micSpeaking = false;
    micSilenceTimerStarted = false;
    isRecording.set(false);

    try { micStream?.getTracks().forEach(t => t.stop()); } catch {}
    micStream = null;
    try { micAudioCtx?.close(); } catch {}
    micAudioCtx = null;
    micAnalyser = null;
  }

  function suspendContinuousForTTS(): void {
    if (!get(isContinuousMode)) return;

    console.log('[useMicrophone] Suspending continuous listening while TTS plays');
    clearWhisperCaptureResources();
  }

  function resumeContinuousAfterTTS(): void {
    if (cleanedUp || !get(isContinuousMode) || !isComponentMounted() || getTTSPlaying()) return;
    if (micStream || micAnalyser || get(isRecording) || micStartInProgress) return;

    console.log('[useMicrophone] Resuming continuous listening after TTS');
    scheduleTimer(() => {
      if (get(isContinuousMode) && !getTTSPlaying() && !micStream && !get(isRecording) && !micStartInProgress) {
        void startMic(true);
      }
    }, 800);
  }

  function createWhisperCapture(stream: MediaStream): WhisperCapture {
    const selectedMime = selectRecorderMimeType();
    const recorder = selectedMime
      ? new MediaRecorder(stream, { mimeType: selectedMime })
      : new MediaRecorder(stream);
    const rawMime = (recorder.mimeType || selectedMime || 'audio/webm').split(';')[0].trim() || 'audio/webm';
    const queryFormat: 'webm' | 'wav' | 'mp3' = rawMime.includes('wav')
      ? 'wav'
      : rawMime.includes('mp3') || rawMime.includes('mpeg') || rawMime.includes('mp4')
        ? 'mp3'
        : 'webm';
    const capture: WhisperCapture = {
      recorder,
      chunks: [],
      startedAt: null,
      contentType: rawMime,
      queryFormat,
    };
    recorder.ondataavailable = (e) => {
      if (e.data?.size) capture.chunks.push(e.data);
    };
    recorder.onstop = () => {
      if (cleanedUp || !isComponentMounted()) return;
      void finalizeMic(capture);
    };
    return capture;
  }

  /**
   * Start microphone recording (Whisper backend) with concurrency & cancellation guards.
   */
  async function startWhisperMic(): Promise<void> {
    if (cleanedUp || !isComponentMounted()) return;
    if (get(isRecording) || micStartInProgress) return;

    const startToken = ++micLifecycleToken;
    micStartInProgress = true;
    let localStream: MediaStream | null = null;
    let localAudioCtx: AudioContext | null = null;

    try {
      const supported = typeof window !== 'undefined' && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
      if (!supported) {
        console.warn('[useMicrophone] getUserMedia unavailable (insecure context or unsupported browser)');
        safeOnSystemMessage('🎤 Microphone is unavailable in this browser context. Open the app from localhost or HTTPS and allow microphone access.');
        return;
      }

      localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (startToken !== micLifecycleToken || cleanedUp || !isComponentMounted()) {
        try { localStream.getTracks().forEach(t => t.stop()); } catch {}
        return;
      }

      localAudioCtx = new AudioContext();
      const source = localAudioCtx.createMediaStreamSource(localStream);
      const localAnalyser = localAudioCtx.createAnalyser();
      localAnalyser.fftSize = 256;
      source.connect(localAnalyser);

      const capture = createWhisperCapture(localStream);

      micStream = localStream;
      micAudioCtx = localAudioCtx;
      micAnalyser = localAnalyser;
      micCapture = capture;

      // In continuous mode, wait for VAD to detect speech before starting recording.
      // In normal mode, start recording immediately.
      if (!get(isContinuousMode)) {
        capture.recorder.start();
        isRecording.set(true);
        capture.startedAt = Date.now();
        safeOnSystemMessage('🎤 Listening... click the microphone again when you are done speaking.');
        signalMicActivity();
      }

      runMicVAD();
    } catch (e) {
      console.error('[useMicrophone] Failed to start mic:', e);
      try { localStream?.getTracks().forEach(t => t.stop()); } catch {}
      try { localAudioCtx?.close(); } catch {}
      if (micStream === localStream) micStream = null;
      if (micAudioCtx === localAudioCtx) {
        micAudioCtx = null;
        micAnalyser = null;
      }
      isRecording.set(false);

      const errorName = e instanceof DOMException ? e.name : '';
      if (errorName === 'NotAllowedError' || errorName === 'SecurityError') {
        safeOnSystemMessage('🎤 Microphone permission was denied. Allow microphone access in the browser, then try again.');
      } else if (errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError') {
        safeOnSystemMessage('🎤 No microphone input device was found.');
      } else if (errorName === 'NotReadableError' || errorName === 'TrackStartError') {
        safeOnSystemMessage('🎤 The microphone is already in use by another app or browser tab.');
      } else {
        safeOnSystemMessage('🎤 Failed to start microphone. Check browser permissions and input device settings.');
      }
    } finally {
      micStartInProgress = false;
    }
  }

  /**
   * Finalize recording and send to STT (Whisper).
   */
  async function finalizeMic(capture: WhisperCapture): Promise<void> {
    let timedOut = false;
    let controller: AbortController | null = null;
    try {
      if (cleanedUp || !isComponentMounted()) return;

      const blob = new Blob(capture.chunks, { type: capture.contentType });
      const dur = capture.startedAt !== null ? (Date.now() - capture.startedAt) : 0;

      console.log('[useMicrophone] Finalizing recording:', dur, 'ms, blob size:', blob.size, 'bytes');

      if (dur < MIC_MIN_DURATION) {
        console.log(`[useMicrophone] Recording too short (${dur}ms), ignoring`);
        return;
      }

      if (blob.size === 0) {
        console.log('[useMicrophone] Recording has no data (0 bytes), ignoring');
        return;
      }

      const buf = await blob.arrayBuffer();
      if (cleanedUp || !isComponentMounted()) return;

      const STT_TIMEOUT_MS = 30000;
      controller = new AbortController();
      activeSttControllers.add(controller);
      const timeoutId = scheduleTimer(() => {
        timedOut = true;
        console.warn('[useMicrophone] STT request timeout after', STT_TIMEOUT_MS, 'ms');
        controller?.abort();
      }, STT_TIMEOUT_MS);

      let res: Response;
      try {
        console.log('[useMicrophone] Sending STT request...');
        res = await apiFetch(`/api/stt?format=${encodeURIComponent(capture.queryFormat)}`, {
          method: 'POST',
          headers: {
            'Content-Type': capture.contentType,
          },
          body: buf,
          signal: controller.signal,
        });
      } finally {
        clearTrackedTimer(timeoutId);
        activeSttControllers.delete(controller);
      }

      if (cleanedUp || !isComponentMounted()) return;

      if (res.ok) {
        const data = await res.json().catch(() => null);
        console.log('[useMicrophone] STT response:', data);

        if (data?.transcript && typeof data.transcript === 'string' && data.transcript.trim()) {
          const transcript = data.transcript.trim();
          const wordCount = transcript.split(/\s+/).length;
          if (get(isContinuousMode) && wordCount < 3 && transcript.length < 15) {
            console.log('[useMicrophone] Continuous mode: ignoring short transcript (likely noise):', transcript);
          } else {
            safeOnTranscript(transcript);
          }
        } else {
          console.log('[useMicrophone] No transcript detected (empty or null response)');
          safeOnSystemMessage('🎤 No speech was detected. Try again and speak a little longer.');
        }
      } else {
        const errorText = await res.text().catch(() => '');
        if (res.status === 500 && errorText.includes('WHISPER_LOADING')) {
          console.log('[useMicrophone] Whisper model still loading...');
          safeOnSystemMessage('⏳ Voice recognition is still loading... please wait a moment and try again.');
        } else {
          console.error('[useMicrophone] STT request failed:', res.status, res.statusText);
        }
      }
    } catch (e) {
      if (cleanedUp || !isComponentMounted()) return;
      if (e instanceof Error && e.name === 'AbortError') {
        if (timedOut) {
          console.error('[useMicrophone] STT request timed out - system may be under heavy load');
          safeOnSystemMessage('⏱️ Voice recognition timed out. The system may be busy - please try again.');
        }
      } else {
        console.error('[useMicrophone] STT failed:', e);
        safeOnSystemMessage('❌ Voice recognition failed. Please try again.');
      }
    } finally {
      if (controller) activeSttControllers.delete(controller);
      capture.chunks = [];
      capture.startedAt = null;
      if (micCapture === capture) {
        micCapture = null;
        isRecording.set(false);
        micSpeaking = false;

        if (!cleanedUp && get(isContinuousMode) && isComponentMounted()) {
          if (!getTTSPlaying()) {
            console.log('[useMicrophone] Continuous mode: restarting VAD...');
            runMicVAD();
          } else {
            console.log('[useMicrophone] Continuous mode: waiting for TTS to finish...');
            const pollForTTSEnd = () => {
              if (cleanedUp || !get(isContinuousMode) || !isComponentMounted()) return;
              if (getTTSPlaying()) {
                scheduleTimer(pollForTTSEnd, 200);
              } else {
                console.log('[useMicrophone] TTS finished, cooldown before VAD restart...');
                scheduleTimer(() => {
                  if (!cleanedUp && get(isContinuousMode) && isComponentMounted() && !getTTSPlaying()) {
                    console.log('[useMicrophone] Restarting VAD after cooldown');
                    runMicVAD();
                  }
                }, 800);
              }
            };
            scheduleTimer(pollForTTSEnd, 200);
          }
        }
      }
    }
  }

  /**
   * Single-loop Voice Activity Detection (cancels any prior rAF loop before starting).
   */
  function runMicVAD(): void {
    cancelMicVADLoop();
    const analyser = micAnalyser;
    if (!analyser || cleanedUp || !isComponentMounted()) return;
    const loopGen = vadLoopGeneration;

    const tickVAD = () => {
      vadRafId = null;
      if (loopGen !== vadLoopGeneration || cleanedUp || !isComponentMounted() || !micAnalyser || micAnalyser !== analyser) {
        return;
      }

      // Don't record while TTS is playing (prevents recording LLM's own voice)
      if (getTTSPlaying()) {
        if (get(isRecording)) {
          const recordingDuration = micCapture?.startedAt != null ? (Date.now() - micCapture.startedAt) : 0;
          if (recordingDuration < MIC_MIN_DURATION) {
            micSpeaking = false;
            micSilenceTimer = clearTrackedTimer(micSilenceTimer);
            micSilenceTimerStarted = false;
          } else {
            console.log('[useMicrophone] TTS started, stopping recording (had', recordingDuration, 'ms)');
            stopMic();
          }
        } else {
          micSpeaking = false;
        }
        if (loopGen === vadLoopGeneration && !cleanedUp && isComponentMounted() && micAnalyser === analyser) {
          vadRafId = requestAnimationFrame(tickVAD);
        }
        return;
      }

      const vol = calculateVoiceVolume(analyser, 150);

      if (vol > MIC_VOICE_THRESHOLD) {
        if (!micSpeaking) {
          console.log('[useMicrophone] Speech started');
          micSpeaking = true;
          micSilenceTimerStarted = false;

          if (get(isContinuousMode) && !get(isRecording) && micStream) {
            if (micCapture && micCapture.recorder.state === 'recording') {
              console.log('[useMicrophone] WARNING: Recorder already recording, skipping start');
              isRecording.set(true);
              vadRafId = requestAnimationFrame(tickVAD);
              return;
            }

            console.log('[useMicrophone] Auto-starting recording (continuous mode)');
            try {
              const capture = createWhisperCapture(micStream);
              micCapture = capture;
              capture.recorder.start();
              isRecording.set(true);
              capture.startedAt = Date.now();
              signalMicActivity();
            } catch (e) {
              console.error('[useMicrophone] Failed to start recorder:', e);
              isRecording.set(false);
            }
          }
        }
        if (micSilenceTimer) {
          micSilenceTimer = clearTrackedTimer(micSilenceTimer);
          micSilenceTimerStarted = false;
        }
      } else if (micSpeaking && get(isRecording) && !micSilenceTimer) {
        const recordingDuration = micCapture?.startedAt != null ? (Date.now() - micCapture.startedAt) : 0;
        if (recordingDuration >= MIC_MIN_DURATION) {
          if (!micSilenceTimerStarted) {
            console.log('[useMicrophone] Silence detected, starting timer...');
            micSilenceTimerStarted = true;
          }
          micSilenceTimer = scheduleTimer(() => {
            console.log('[useMicrophone] Silence timer expired, stopping recording');
            micSpeaking = false;
            micSilenceTimerStarted = false;
            micSilenceTimer = null;
            stopMic();
          }, MIC_SILENCE_DELAY);
        }
      }

      if (loopGen === vadLoopGeneration && !cleanedUp && isComponentMounted() && micAnalyser === analyser) {
        vadRafId = requestAnimationFrame(tickVAD);
      }
    };
    vadRafId = requestAnimationFrame(tickVAD);
  }

  /**
   * Toggle continuous mode (used by long-press or right-click on desktop).
   */
  function toggleContinuousMode(): void {
    const currentMode = get(isContinuousMode);

    if (currentMode) {
      isContinuousMode.set(false);
      if (get(isRecording)) stopMic();
      clearWhisperCaptureResources();
    } else {
      isContinuousMode.set(true);
      void startMic(true);
    }
  }

  /**
   * Setup Media Session API to capture hardware buttons (earbuds, Bluetooth headsets).
   */
  function setupMediaSession(): void {
    if (cleanedUp || typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
      console.warn('[MediaSession] API not available in this browser');
      return;
    }

    if (mediaSessionEnabled) {
      console.log('[MediaSession] Already enabled');
      return;
    }

    // Release any prior audio element before creating a new one
    if (mediaSessionSilentAudio) {
      try {
        mediaSessionSilentAudio.pause();
        mediaSessionSilentAudio.removeAttribute?.('src');
        mediaSessionSilentAudio.src = '';
      } catch {}
      mediaSessionSilentAudio = null;
    }

    const silentAudio = new Audio();
    silentAudio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
    silentAudio.loop = true;
    silentAudio.volume = 0.001;
    mediaSessionSilentAudio = silentAudio;

    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Ainekio OS Voice Input',
      artist: 'Ready to listen',
      album: 'Voice Assistant',
    });

    navigator.mediaSession.setActionHandler('play', () => {
      console.log('[MediaSession] Play pressed - starting mic');
      mediaSessionSilentAudio?.play().catch(() => {});
      if (!get(isRecording) && !conversationModeActive && !get(isContinuousMode)) {
        toggleConversationMode();
      }
      navigator.mediaSession.playbackState = 'playing';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Ainekio OS Voice Input',
        artist: 'Listening...',
        album: 'Voice Assistant',
      });
    });

    navigator.mediaSession.setActionHandler('pause', () => {
      console.log('[MediaSession] Pause pressed - toggling mic');
      if (get(isRecording)) {
        stopMic();
        navigator.mediaSession.metadata = new MediaMetadata({
          title: 'Ainekio OS Voice Input',
          artist: 'Ready to listen',
          album: 'Voice Assistant',
        });
      } else {
        if (!conversationModeActive && !get(isContinuousMode)) {
          toggleConversationMode();
        }
        navigator.mediaSession.metadata = new MediaMetadata({
          title: 'Ainekio OS Voice Input',
          artist: 'Listening...',
          album: 'Voice Assistant',
        });
      }
      navigator.mediaSession.playbackState = get(isRecording) ? 'playing' : 'paused';
    });

    navigator.mediaSession.setActionHandler('stop', () => {
      console.log('[MediaSession] Stop pressed - stopping mic');
      if (get(isRecording)) {
        stopMic();
      }
      if (conversationModeActive || get(isContinuousMode)) {
        toggleConversationMode();
      }
      mediaSessionSilentAudio?.pause();
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Ainekio OS Voice Input',
        artist: 'Stopped',
        album: 'Voice Assistant',
      });
    });

    silentAudio.play().then(() => {
      if (cleanedUp || mediaSessionSilentAudio !== silentAudio) {
        try {
          silentAudio.pause();
          silentAudio.removeAttribute?.('src');
          silentAudio.src = '';
        } catch {}
        return;
      }
      console.log('[MediaSession] Enabled - hardware buttons will trigger mic');
      mediaSessionEnabled = true;
      navigator.mediaSession.playbackState = 'paused';
    }).catch((err) => {
      console.warn('[MediaSession] Could not start - user interaction required first:', err.message);
    });
  }

  /**
   * Disable Media Session hardware button capture and release the silent audio loop.
   */
  function disableMediaSession(): void {
    if (mediaSessionSilentAudio) {
      try {
        mediaSessionSilentAudio.pause();
        mediaSessionSilentAudio.removeAttribute?.('src');
        mediaSessionSilentAudio.src = '';
        mediaSessionSilentAudio.load?.();
      } catch {}
      mediaSessionSilentAudio = null;
    }

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('stop', null);
        navigator.mediaSession.metadata = null;
      } catch {}
    }

    mediaSessionEnabled = false;
    console.log('[MediaSession] Disabled');
  }

  /**
   * Cleanup function to call on component unmount.
   * Stops active capture without triggering post-unmount STT upload,
   * aborts in-flight STT fetches, cancels timers/rAF, and releases audio.
   */
  function cleanup(): void {
    cleanedUp = true;
    conversationModeActive = false;
    setConversationState('IDLE');

    clearAllTimers();
    cancelMicVADLoop();

    for (const controller of activeSttControllers) {
      controller.abort();
    }
    activeSttControllers.clear();

    if (isMobileDevice) {
      cancelMobileSpeech();
      cleanupMobileMessageListener();
    }

    // Null recorder.onstop BEFORE stopping tracks/recorder so unmount never uploads to /api/stt
    clearWhisperCaptureResources(true);
    disableMediaSession();

    isRecording.set(false);
    isContinuousMode.set(false);
    isNativeMode.set(false);
    interimTranscript.set('');
    isConversationMode.set(false);
  }

  return {
    // Stores
    isRecording,
    isContinuousMode,
    isNativeMode,
    interimTranscript,
    isConversationMode,

    // Methods
    loadVADSettings,
    startMic,
    stopMic,
    toggleContinuousMode,
    toggleConversationMode,
    suspendContinuousForTTS,
    resumeContinuousAfterTTS,
    cleanup,

    // Media Session (hardware button capture)
    setupMediaSession,
    disableMediaSession,

    // Utilities
    isMobileDevice: () => isMobileDevice,
  };
}
