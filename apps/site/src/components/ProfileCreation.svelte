<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  import { apiFetch } from '../lib/client/api-config';

  const dispatch = createEventDispatcher<{ created: { username: string; role: 'standard' | 'guest' } }>();

  let username = '';
  let password = '';
  let confirmPassword = '';
  let displayName = '';
  let email = '';
  let role: 'standard' | 'guest' = 'standard';
  let creating = false;
  let error = '';
  let success = '';
  let createdRecoveryCodes: string[] = [];
  let showForm = false;

  async function handleCreate() {
    error = '';
    success = '';
    createdRecoveryCodes = [];

    const trimmedUsername = username.trim();

    // Client-side validation
    if (!trimmedUsername) {
      error = 'Username is required';
      return;
    }

    if (trimmedUsername.length < 3 || trimmedUsername.length > 50) {
      error = 'Username must be 3-50 characters';
      return;
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(trimmedUsername)) {
      error = 'Username can only contain letters, numbers, underscore, and hyphen';
      return;
    }

    if (!password || password.trim() === '') {
      error = 'Password is required';
      return;
    }

    if (password.length < 6) {
      error = 'Password must be at least 6 characters';
      return;
    }

    if (password !== confirmPassword) {
      error = 'Passwords do not match';
      return;
    }

    creating = true;

    try {
      const createdRole = role;
      const response = await apiFetch('/api/profiles/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: trimmedUsername,
          password,
          displayName: displayName.trim() || undefined,
          email: email.trim() || undefined,
          role: createdRole,
        }),
      });

      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Failed to create profile');

      const roleMessage =
        createdRole === 'standard'
          ? 'User can now log in with full access to their own profile.'
          : 'User can now log in as a read-only guest.';

      const returnedCodes = Array.isArray(data.recoveryCodes)
        ? data.recoveryCodes.filter((code: unknown): code is string => typeof code === 'string' && code.length > 0)
        : [];

      const message = `Profile '${trimmedUsername}' created successfully! ${roleMessage}`;
      handleCancel();
      success = message;
      createdRecoveryCodes = returnedCodes;
      dispatch('created', { username: trimmedUsername, role: createdRole });
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to create profile';
      console.error(err);
    } finally {
      creating = false;
    }
  }

  function handleCancel() {
    showForm = false;
    username = '';
    password = '';
    confirmPassword = '';
    displayName = '';
    email = '';
    role = 'standard';
    error = '';
    success = '';
    createdRecoveryCodes = [];
  }
</script>

<div class="p-6 border-2 border-green-500 rounded-lg bg-green-50 dark:bg-green-950 mb-8">
  <h2 class="m-0 mb-2 text-xl text-green-600 dark:text-green-300">➕ Create Profile</h2>
  <p class="m-0 mb-4 text-sm text-green-700 dark:text-green-200">
    Create a new user account with full profile directory structure and authentication credentials.
  </p>

  {#if error}
    <div role="alert" class="banner banner-error mb-4">{error}</div>
  {/if}

  {#if success}
    <div role="status" class="banner banner-success mb-4">{success}</div>
  {/if}

  {#if createdRecoveryCodes.length > 0}
    <div class="mb-4 p-4 bg-white dark:bg-gray-900 border border-green-300 dark:border-green-700 rounded-lg">
      <div class="flex justify-between items-center mb-2">
        <strong class="text-sm text-green-800 dark:text-green-200">🔑 Recovery Codes for New Account</strong>
        <button type="button" class="btn-secondary btn-sm" on:click={() => (createdRecoveryCodes = [])}>
          Dismiss
        </button>
      </div>
      <p class="m-0 mb-3 text-xs text-gray-600 dark:text-gray-400">
        Save these recovery codes securely. Each code can only be used once to reset the password.
      </p>
      <div class="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
        {#each createdRecoveryCodes as code, index}
          <div class="flex items-center gap-2 p-2 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded">
            <span class="text-xs font-semibold text-gray-500 dark:text-gray-400">{(index + 1).toString().padStart(2, '0')}.</span>
            <code class="font-mono text-xs font-semibold text-violet-600 dark:text-violet-400 tracking-wider">{code}</code>
          </div>
        {/each}
      </div>
    </div>
  {/if}

  {#if !showForm}
    <button class="py-3 px-6 bg-green-500 text-white border-0 rounded-md text-sm font-semibold cursor-pointer hover:bg-green-600 transition-colors" on:click={() => (showForm = true)}>
      Create New Profile
    </button>
  {:else}
    <form on:submit|preventDefault={handleCreate} class="flex flex-col gap-4">
      <div class="form-group">
        <label for="create-username" class="font-semibold text-sm text-green-700 dark:text-green-200">
          Username <span class="text-red-500">*</span>
        </label>
        <input
          id="create-username"
          type="text"
          bind:value={username}
          placeholder="john-doe"
          disabled={creating}
          required
          class="form-input"
        />
        <small class="text-xs text-gray-500 dark:text-gray-400">3-50 characters, letters, numbers, underscore, and hyphen only</small>
      </div>

      <div class="form-group">
        <label for="create-password" class="font-semibold text-sm text-green-700 dark:text-green-200">
          Password <span class="text-red-500">*</span>
        </label>
        <input
          id="create-password"
          type="password"
          bind:value={password}
          placeholder="Minimum 6 characters"
          disabled={creating}
          required
          class="form-input"
        />
      </div>

      <div class="form-group">
        <label for="create-confirmPassword" class="font-semibold text-sm text-green-700 dark:text-green-200">
          Confirm Password <span class="text-red-500">*</span>
        </label>
        <input
          id="create-confirmPassword"
          type="password"
          bind:value={confirmPassword}
          placeholder="Re-enter password"
          disabled={creating}
          required
          class="form-input"
        />
      </div>

      <div class="form-group">
        <label for="create-displayName" class="font-semibold text-sm text-green-700 dark:text-green-200">
          Display Name <span class="font-normal text-gray-500">(optional)</span>
        </label>
        <input
          id="create-displayName"
          type="text"
          bind:value={displayName}
          placeholder="John Doe"
          disabled={creating}
          class="form-input"
        />
      </div>

      <div class="form-group">
        <label for="create-email" class="font-semibold text-sm text-green-700 dark:text-green-200">
          Email <span class="font-normal text-gray-500">(optional)</span>
        </label>
        <input
          id="create-email"
          type="email"
          bind:value={email}
          placeholder="john@example.com"
          disabled={creating}
          class="form-input"
        />
      </div>

      <div class="form-group">
        <label for="create-role" class="font-semibold text-sm text-green-700 dark:text-green-200">
          Role <span class="text-red-500">*</span>
        </label>
        <select id="create-role" bind:value={role} disabled={creating} class="form-input">
          <option value="standard">Standard User</option>
          <option value="guest">Guest</option>
        </select>
        <small class="text-xs text-gray-500 dark:text-gray-400">
          {#if role === 'standard'}
            <strong>Standard User:</strong> Full access to own profile, read-only docs, cannot access other profiles
          {:else}
            <strong>Guest:</strong> Read-only access to docs and shared content
          {/if}
        </small>
      </div>

      <div class="flex gap-3 justify-end mt-2">
        <button
          type="button"
          class="btn-secondary"
          on:click={handleCancel}
          disabled={creating}
        >
          Cancel
        </button>
        <button type="submit" class="py-3 px-6 bg-green-500 text-white border-0 rounded text-sm font-semibold cursor-pointer hover:bg-green-600 disabled:opacity-50 disabled:cursor-not-allowed" disabled={creating}>
          {creating ? 'Creating...' : 'Create Profile'}
        </button>
      </div>
    </form>
  {/if}
</div>

<style>
  /* Form group layout */
  .form-group {
    @apply flex flex-col gap-2;
  }

  /* Focus ring for green theme */
  .form-group :global(input:focus),
  .form-group :global(select:focus) {
    @apply ring-2 ring-green-500/20 border-green-500;
  }
</style>
