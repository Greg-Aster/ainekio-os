/**
 * MetaHuman OS - React Native App
 *
 * This is a thin wrapper that:
 * 1. Starts nodejs-mobile-react-native backend (Node.js 18)
 * 2. Loads Svelte UI in WebView
 * 3. Bridges communication between WebView and Node.js
 * 4. Provides native speech-to-text via device's speech recognition
 *
 * The SAME @metahuman/core handlers run on mobile as on web.
 * No more separate code paths!
 */

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { StyleSheet, View, ActivityIndicator, Text, Platform, Linking, PermissionsAndroid, Pressable } from 'react-native';
import { WebView, WebViewMessageEvent } from 'react-native-webview';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';
import nodejs from 'nodejs-mobile-react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import Voice, { SpeechResultsEvent, SpeechErrorEvent } from '@react-native-voice/voice';

interface NodeStatus {
  ready: boolean;
  httpPort: number | null;
  error: string | null;
}

export function isTrustedLocalOriginUrl(rawUrl: unknown, httpPort: number | null): boolean {
  if (!httpPort || typeof rawUrl !== 'string') {
    return false;
  }
  if (/[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    return false;
  }
  const expectedOrigin = `http://127.0.0.1:${httpPort}`;
  return (
    rawUrl === expectedOrigin ||
    rawUrl.startsWith(`${expectedOrigin}/`) ||
    rawUrl.startsWith(`${expectedOrigin}?`) ||
    rawUrl.startsWith(`${expectedOrigin}#`)
  );
}

interface ParsedUrlLike {
  protocol?: string;
  username?: string;
  password?: string;
  hostname?: string;
}

export function validateExternalHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }

  let parsed: ParsedUrlLike;
  try {
    parsed = new URL(trimmed) as unknown as ParsedUrlLike;
  } catch {
    return null;
  }

  const protocol = typeof parsed.protocol === 'string' ? parsed.protocol.toLowerCase() : '';
  if (protocol !== 'https:' && protocol !== 'http:') {
    return null;
  }

  // Enforce explicit http(s):// authority syntax and reject embedded credentials
  // across both standard WHATWG URL and React Native's URL implementation.
  const authorityMatch = /^https?:\/\/([^/?#]+)/i.exec(trimmed);
  if (!authorityMatch) {
    return null;
  }
  const authority = authorityMatch[1];
  if (!authority || authority.includes('@') || authority.includes('\\')) {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }

  return trimmed;
}

export default function App() {
  const webviewRef = useRef<WebView>(null);
  const [nodeStatus, setNodeStatus] = useState<NodeStatus>({
    ready: false,
    httpPort: null,
    error: null,
  });

  // Request microphone permission (Android)
  const requestMicPermission = useCallback(async (): Promise<boolean> => {
    if (Platform.OS !== 'android') {
      return true; // iOS handles permissions differently
    }

    try {
      const granted = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        {
          title: 'Microphone Permission',
          message: 'MetaHuman needs access to your microphone for voice input.',
          buttonNeutral: 'Ask Me Later',
          buttonNegative: 'Cancel',
          buttonPositive: 'OK',
        }
      );
      const hasPermission = granted === PermissionsAndroid.RESULTS.GRANTED;
      if (__DEV__) {
        console.log('[App] Microphone permission:', hasPermission ? 'granted' : 'denied');
      }
      return hasPermission;
    } catch (err) {
      console.error('[App] Permission request error:', err instanceof Error ? err.message : 'Unknown error');
      return false;
    }
  }, []);

  // Send message to WebView
  const sendToWebView = useCallback((message: object) => {
    if (webviewRef.current) {
      webviewRef.current.postMessage(JSON.stringify(message));
    }
  }, []);

  // Voice event handlers
  const onSpeechStart = useCallback(() => {
    if (__DEV__) {
      console.log('[App] Speech started');
    }
    sendToWebView({ type: 'speech-start' });
  }, [sendToWebView]);

  const onSpeechEnd = useCallback(() => {
    if (__DEV__) {
      console.log('[App] Speech ended');
    }
    sendToWebView({ type: 'speech-end' });
  }, [sendToWebView]);

  const onSpeechResults = useCallback((e: SpeechResultsEvent) => {
    const transcript = e.value?.[0] || '';
    if (__DEV__) {
      console.log('[App] Speech final result received (length):', transcript.length);
    }
    // Send final transcript to WebView
    sendToWebView({ type: 'speech-result', transcript, isFinal: true });
  }, [sendToWebView]);

  const onSpeechPartialResults = useCallback((e: SpeechResultsEvent) => {
    const interimTranscript = e.value?.[0] || '';
    if (__DEV__) {
      console.log('[App] Speech partial result received (length):', interimTranscript.length);
    }
    // Send interim transcript to WebView for real-time display
    sendToWebView({ type: 'speech-result', transcript: interimTranscript, isFinal: false });
  }, [sendToWebView]);

  const onSpeechError = useCallback((e: SpeechErrorEvent) => {
    const errorMsg = e.error?.message || 'Speech recognition error';
    console.error('[App] Speech error:', errorMsg);
    sendToWebView({ type: 'speech-error', error: errorMsg });
  }, [sendToWebView]);

  // Start speech recognition
  const startSpeechRecognition = useCallback(async () => {
    try {
      // Check/request permission first
      const hasPermission = await requestMicPermission();
      if (!hasPermission) {
        sendToWebView({ type: 'speech-error', error: 'Microphone permission denied' });
        return;
      }

      if (__DEV__) {
        console.log('[App] Starting speech recognition...');
      }
      await Voice.start('en-US');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start speech recognition';
      console.error('[App] Failed to start speech recognition:', message);
      sendToWebView({ type: 'speech-error', error: message });
    }
  }, [requestMicPermission, sendToWebView]);

  // Stop speech recognition
  const stopSpeechRecognition = useCallback(async () => {
    try {
      if (__DEV__) {
        console.log('[App] Stopping speech recognition...');
      }
      await Voice.stop();
    } catch (err) {
      console.error('[App] Failed to stop speech recognition:', err instanceof Error ? err.message : 'Unknown error');
    }
  }, []);

  // Cancel speech recognition (discard results)
  const cancelSpeechRecognition = useCallback(async () => {
    try {
      if (__DEV__) {
        console.log('[App] Cancelling speech recognition...');
      }
      await Voice.cancel();
    } catch (err) {
      console.error('[App] Failed to cancel speech recognition:', err instanceof Error ? err.message : 'Unknown error');
    }
  }, []);

  const startBackend = useCallback(() => {
    setNodeStatus({
      ready: false,
      httpPort: null,
      error: null,
    });
    if (__DEV__) {
      console.log('[App] Starting Node.js backend...');
    }
    try {
      nodejs.start('main.js');
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to start Node.js backend';
      console.error('[App] Node.js startup failed:', errorMessage);
      setNodeStatus({
        ready: false,
        httpPort: null,
        error: errorMessage,
      });
    }
  }, []);

  // Set up Voice event listeners. Microphone access is requested only when used.
  useEffect(() => {
    Voice.onSpeechStart = onSpeechStart;
    Voice.onSpeechEnd = onSpeechEnd;
    Voice.onSpeechResults = onSpeechResults;
    Voice.onSpeechPartialResults = onSpeechPartialResults;
    Voice.onSpeechError = onSpeechError;

    // Check if speech recognition is available
    Voice.isAvailable()
      .then((available) => {
        if (__DEV__) {
          console.log('[App] Speech recognition available:', Boolean(available));
        }
      })
      .catch((err) => {
        console.error('[App] Failed to check speech availability:', err instanceof Error ? err.message : 'Unknown error');
      });

    return () => {
      Voice.destroy()
        .catch((err) => {
          console.error('[App] Failed to destroy Voice module:', err instanceof Error ? err.message : 'Unknown error');
        })
        .finally(() => {
          Voice.removeAllListeners();
        });
    };
  }, [onSpeechStart, onSpeechEnd, onSpeechResults, onSpeechPartialResults, onSpeechError]);

  useEffect(() => {
    // Listen for messages from Node.js backend
    const handleNodeMessage = (msg: unknown) => {
      if (!msg || typeof msg !== 'object') {
        if (__DEV__) {
          console.warn('[App] Ignoring malformed message from Node.js');
        }
        return;
      }

      const payload = msg as { type?: unknown; port?: unknown; error?: unknown };
      const msgType = typeof payload.type === 'string' ? payload.type : '';
      if (__DEV__) {
        console.log('[App] Message from Node.js, type:', msgType || 'unknown');
      }

      if (msgType === 'ready') {
        if (__DEV__) {
          console.log('[App] Node.js backend ready');
        }
        setNodeStatus(prev => ({ ...prev, ready: true, error: null }));
      } else if (
        msgType === 'http-ready' &&
        typeof payload.port === 'number' &&
        Number.isInteger(payload.port) &&
        payload.port > 0 &&
        payload.port <= 65535
      ) {
        if (__DEV__) {
          console.log('[App] HTTP server ready on port:', payload.port);
        }
        setNodeStatus(prev => ({ ...prev, httpPort: payload.port as number, error: null }));
      } else if (msgType === 'error') {
        const errorMessage = typeof payload.error === 'string' && payload.error.trim()
          ? payload.error
          : 'Mobile backend failed to start';
        console.error('[App] Node.js error:', errorMessage);
        setNodeStatus(prev => ({ ...prev, error: errorMessage }));
      }

      // Forward other messages to WebView if needed
      if (webviewRef.current && msgType !== 'ready' && msgType !== 'http-ready') {
        webviewRef.current.postMessage(JSON.stringify(payload));
      }
    };
    nodejs.channel.addListener('message', handleNodeMessage);

    startBackend();

    return () => {
      // Some versions of nodejs-mobile-react-native might not have removeListener
      if (typeof nodejs.channel.removeListener === 'function') {
        nodejs.channel.removeListener('message', handleNodeMessage);
      }
    };
  }, [startBackend]);

  // Handle messages from WebView
  const handleWebViewMessage = async (event: WebViewMessageEvent) => {
    if (!isTrustedLocalOriginUrl(event.nativeEvent?.url, nodeStatus.httpPort)) {
      console.warn('[App] Blocked WebView bridge message from untrusted origin');
      return;
    }

    try {
      const parsed = JSON.parse(event.nativeEvent.data);
      if (!parsed || typeof parsed !== 'object') {
        return;
      }
      const data = parsed as { type?: unknown; url?: unknown };
      const messageType = typeof data.type === 'string' ? data.type : '';
      if (__DEV__) {
        console.log('[App] Message from WebView, type:', messageType || 'unknown');
      }

      // Handle native speech recognition requests
      if (messageType === 'speech-start') {
        await startSpeechRecognition();
        return;
      }

      if (messageType === 'speech-stop') {
        await stopSpeechRecognition();
        return;
      }

      if (messageType === 'speech-cancel') {
        await cancelSpeechRecognition();
        return;
      }

      // Handle URL opening (for APK downloads, etc.)
      if (messageType === 'open-url') {
        const validatedUrl = validateExternalHttpUrl(data.url);
        if (!validatedUrl) {
          console.warn('[App] Rejected disallowed open-url request');
          sendToWebView({
            type: 'url-opened',
            url: typeof data.url === 'string' ? data.url : '',
            success: false,
            error: 'Only valid http and https URLs without embedded credentials can be opened.',
          });
          return;
        }

        // Check if this is an APK download
        const lowerUrl = validatedUrl.toLowerCase();
        const isApk = lowerUrl.endsWith('.apk') || lowerUrl.includes('/api/mobile/download');
        if (__DEV__) {
          console.log('[App] Opening validated external URL, isApk:', isApk);
        }

        try {
          const supported = await Linking.canOpenURL(validatedUrl);
          if (supported) {
            await Linking.openURL(validatedUrl);
            if (__DEV__) {
              console.log('[App] External URL opened successfully');
            }
            sendToWebView({
              type: 'url-opened',
              url: validatedUrl,
              success: true,
              isApk,
              message: isApk
                ? 'Download started. After download completes, tap the notification to install. ' +
                  'If installation is blocked, go to Settings > Apps > MetaHuman OS > Install unknown apps > Allow'
                : undefined,
            });
          } else {
            console.error('[App] Cannot open external URL (not supported by device)');
            sendToWebView({
              type: 'url-opened',
              url: validatedUrl,
              success: false,
              error: 'URL not supported by this device. Try copying the URL manually.',
            });
          }
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : 'Failed to open URL';
          console.error('[App] Failed to open external URL:', errorMessage);
          sendToWebView({
            type: 'url-opened',
            url: validatedUrl,
            success: false,
            error: errorMessage,
          });
        }
        return;
      }

      // Open app settings (for enabling "Install unknown apps")
      if (messageType === 'open-app-settings') {
        if (__DEV__) {
          console.log('[App] Opening app settings');
        }
        try {
          await Linking.openSettings();
          sendToWebView({ type: 'settings-opened', success: true });
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : 'Failed to open settings';
          console.error('[App] Failed to open settings:', errorMessage);
          sendToWebView({ type: 'settings-opened', success: false, error: errorMessage });
        }
        return;
      }
    } catch (e) {
      console.error('[App] Failed to parse WebView message:', e instanceof Error ? e.message : 'Unknown error');
    }
  };

  const handleShouldStartLoadWithRequest = useCallback((request: ShouldStartLoadRequest): boolean => {
    if (isTrustedLocalOriginUrl(request?.url, nodeStatus.httpPort)) {
      return true;
    }

    // Never allow non-local origins or arbitrary schemes to load inside the privileged WebView.
    // Open validated top-frame http(s) links in the system browser instead.
    const externalUrl = validateExternalHttpUrl(request?.url);
    if (externalUrl && request.isTopFrame !== false && (Platform.OS === 'android' || request.navigationType === 'click')) {
      Linking.openURL(externalUrl).catch((err) => {
        console.error('[App] Failed to open external link:', err instanceof Error ? err.message : 'Unknown error');
      });
    } else if (__DEV__) {
      console.warn('[App] Blocked WebView navigation outside pinned local origin');
    }
    return false;
  }, [nodeStatus.httpPort]);

  // Show non-spinning error view if backend startup failed before HTTP became ready
  if (!nodeStatus.httpPort && nodeStatus.error) {
    return (
      <SafeAreaProvider>
        <SafeAreaView style={styles.loadingContainer}>
          <Text style={styles.errorTitle}>Unable to start local backend</Text>
          <Text style={styles.errorText}>{nodeStatus.error}</Text>
          <Pressable style={styles.retryButton} onPress={startBackend} accessibilityRole="button">
            <Text style={styles.retryButtonText}>Retry</Text>
          </Pressable>
        </SafeAreaView>
      </SafeAreaProvider>
    );
  }

  // Show loading screen until Node.js HTTP server is ready
  if (!nodeStatus.httpPort) {
    return (
      <SafeAreaProvider>
        <SafeAreaView style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#10b981" />
          <Text style={styles.loadingText}>
            {nodeStatus.ready
              ? 'Starting HTTP server...'
              : 'Starting Node.js backend...'}
          </Text>
          <Text style={styles.loadingSubtext}>
            Node.js 18 with native fetch
          </Text>
        </SafeAreaView>
      </SafeAreaProvider>
    );
  }

  // WebView loads from local Node.js HTTP server
  // This is the UNIFIED ARCHITECTURE - same as web:
  // - Node.js serves static UI files AND handles API routes
  // - WebView makes HTTP requests to localhost:4322
  // - Cookies, sessions, auth all work identically to web
  const localOrigin = `http://127.0.0.1:${nodeStatus.httpPort}`;
  const webViewSource = { uri: localOrigin };

  return (
    <SafeAreaProvider>
      <View style={styles.container}>
        <WebView
          ref={webviewRef}
          source={webViewSource}
          key={`webview-${nodeStatus.httpPort}`}
          style={styles.webview}
          onMessage={handleWebViewMessage}
          onShouldStartLoadWithRequest={handleShouldStartLoadWithRequest}
          onError={(syntheticEvent) => {
            const { nativeEvent } = syntheticEvent;
            console.error('[App] WebView error:', nativeEvent.code, nativeEvent.description);
          }}
          onHttpError={(syntheticEvent) => {
            const { nativeEvent } = syntheticEvent;
            console.error('[App] WebView HTTP error:', nativeEvent.statusCode);
          }}
          javaScriptEnabled={true}
          domStorageEnabled={true}
          mediaPlaybackRequiresUserAction={false}
          allowFileAccess={false}
          mixedContentMode="never"
          originWhitelist={[localOrigin]}
        />
      </View>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0a0a0a',
  },
  webview: {
    flex: 1,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 24,
    backgroundColor: '#0a0a0a',
  },
  loadingText: {
    marginTop: 16,
    fontSize: 16,
    color: '#e5e5e5',
  },
  loadingSubtext: {
    marginTop: 8,
    fontSize: 12,
    color: '#737373',
  },
  errorTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#f87171',
    textAlign: 'center',
  },
  errorText: {
    marginTop: 12,
    fontSize: 14,
    color: '#e5e5e5',
    textAlign: 'center',
  },
  retryButton: {
    marginTop: 20,
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
    backgroundColor: '#10b981',
  },
  retryButtonText: {
    fontSize: 15,
    fontWeight: '600',
    color: '#0a0a0a',
  },
});
