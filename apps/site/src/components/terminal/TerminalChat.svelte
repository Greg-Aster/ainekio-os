<script lang="ts">
  import { onMount } from 'svelte';
  import type { TerminalEvent, TerminalSession } from '@metahuman/core/terminal/types';
  import { TerminalController } from './controller';

  let controller: TerminalController | undefined;
  let session: TerminalSession | undefined;
  let transcript = '';
  let error = '';
  let inFlightActions = 0;
  let busy = false;
  let mounted = false;
  export let running = false;
  $: running = session?.phase === 'running';

  function receive(event: TerminalEvent) {
    const active = controller;
    if (!mounted || !active) return;
    if (event.type === 'error') {
      error = event.error;
      if (!active.selected) session = undefined;
    } else if (event.type === 'state') {
      const nextSession = event.state.status === 'running' && active.selected
        ? event.state.sessions.find(item => item.id === active.selected)
        : undefined;
      if (!nextSession || (session && session.id !== nextSession.id)) {
        transcript = '';
      }
      session = nextSession;
      if (nextSession && error === 'Terminal connection interrupted. Reconnecting…') {
        error = '';
      }
    } else if (event.id === active.selected && event.text !== undefined) {
      transcript = event.text;
      error = '';
    }
  }
  async function action(work: () => Promise<void>) {
    inFlightActions += 1;
    busy = inFlightActions > 0;
    error = '';
    try { await work(); }
    catch (cause) { if (mounted && (cause as Error).name !== 'AbortError') error = (cause as Error).message; throw cause; }
    finally {
      inFlightActions = Math.max(0, inFlightActions - 1);
      busy = inFlightActions > 0;
    }
  }
  async function refresh(): Promise<void> {
    const active = controller;
    if (!mounted || !active) return;
    await action(() => active.refresh());
  }
  export async function send(message: string, chatSessionId?: string): Promise<void> {
    const active = controller;
    if (!mounted || !active) throw new Error('Terminal chat is still loading.');
    await action(() => active.send(message, chatSessionId));
  }
  export async function close(): Promise<void> {
    const active = controller;
    if (!mounted || !active) return;
    await action(async () => {
      try {
        await active.close();
      } finally {
        if (mounted && !active.selected) {
          session = undefined;
          transcript = '';
        }
      }
    });
  }
  onMount(() => {
    mounted = true;
    const active = new TerminalController(receive, message => {
      if (!mounted) return;
      error = message;
      if (!active.selected) session = undefined;
    });
    controller = active;
    void action(() => active.refresh()).catch(() => {});
    return () => {
      mounted = false;
      active.dispose();
      if (controller === active) controller = undefined;
    };
  });
</script>

<section aria-label="Terminal conversation" class="terminal-chat">
  <div class="terminal-actions">
    <span>{session?.provider === 'qwen-code' ? 'Qwen Code' : session?.provider === 'claude-code' ? 'Claude Code' : session?.provider === 'gemini' ? 'Gemini' : session?.provider === 'codex' ? 'Codex' : 'Terminal'} · {session ? `${session.phase === 'completed' ? 'ready' : session.phase} · ${session.diagnostic?.pending || 0} queued` : 'starts with your first message'}</span>
    {#if session?.trust}
      <span class="trust-badge" class:online-shield={session.trust.onlineExposed} title="Active Ainekio OS Trust & Online Exposure CLI boundary">
        {session.trust.summary}
      </span>
    {/if}
    <button disabled={busy} on:click={() => refresh().catch(() => {})}>Reconnect</button>
    {#if session}<button disabled={busy} on:click={() => close().catch(() => {})}>Close session</button>{/if}
  </div>
  {#if error || session?.error}<p role="alert">{error || session?.error}</p>{/if}
  {#if transcript}<details><summary>Terminal activity</summary><pre aria-label="Terminal transcript">{transcript}</pre></details>
  {:else}<p>Select “⌨️ Terminal” and send a message to talk directly to the Big Brother coding agent session. CLI file/shell permissions follow your active Trust Level and Online Exposure Shield.</p>{/if}
</section>

<style>
  .terminal-chat { padding: 1rem; }
  .terminal-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; font-size: .8rem; color: var(--text-muted, #9ca3af); }
  .trust-badge { border: 1px solid var(--border-color, #374151); border-radius: 999px; padding: .15rem .55rem; font-size: .75rem; color: #cbd5e1; background: rgba(30, 41, 59, 0.55); }
  .trust-badge.online-shield { border-color: #f59e0b; color: #fcd34d; background: rgba(120, 53, 15, 0.35); }
  button { border: 1px solid var(--border-color, #374151); border-radius: .4rem; padding: .25rem .6rem; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; margin-top: 1rem; font-size: .85rem; }
  p { margin-top: .75rem; }
  [role="alert"] { color: #f87171; }
</style>
