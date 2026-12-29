'use client';

import { useState } from 'react';
import { supabase } from '../auth-client';
import { safeRedirectPath } from '../redirect';
import { MIN_PASSWORD_LENGTH, validatePassword } from '../password';

export function RegisterForm({ onSuccess, onLoginClick }: { onSuccess?: () => void; onLoginClick?: () => void }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.SyntheticEvent) => {
    e.preventDefault();
    setError('');
    const passwordCheck = validatePassword(password);
    if (!passwordCheck.valid) {
      setError(passwordCheck.error);
      return;
    }
    setLoading(true);
    const requested = new URLSearchParams(window.location.search).get('redirect');
    const callbackUrl = new URL('/auth/callback', window.location.origin);
    callbackUrl.searchParams.set('next', safeRedirectPath(requested));
    const { data, error: err } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { name },
        emailRedirectTo: callbackUrl.toString(),
      },
    });
    if (err) {
      setError(err.message);
    } else if (data.session) {
      onSuccess?.();
    } else {
      setNotice('Account registration was submitted. Check your email for a confirmation link before signing in.');
    }
    setLoading(false);
  };

  return (
    <div style={{ maxWidth: 400, margin: '0 auto', padding: 'var(--spacing-8)' }}>
      <h1 style={{ fontSize: 'var(--text-2xl)', fontWeight: 700, marginBottom: 'var(--spacing-6)', color: 'var(--color-text-primary)' }}>Create Account</h1>
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-4)' }}>
        {error && (
          <div role="alert" style={{ padding: 'var(--spacing-3)', background: 'color-mix(in srgb, var(--color-red-500) 10%, transparent)', borderRadius: 'var(--radius-md)', color: 'var(--color-red-400)', fontSize: 'var(--text-sm)' }}>{error}</div>
        )}
        {notice && (
          <div role="status" style={{ padding: 'var(--spacing-3)', background: 'var(--color-bg-secondary)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-secondary)', fontSize: 'var(--text-sm)' }}>{notice}</div>
        )}
        <div>
          <label style={{ display: 'block', fontSize: 'var(--text-sm)', fontWeight: 500, color: 'var(--color-text-secondary)', marginBottom: 'var(--spacing-1)' }}>Name</label>
          <input
            type="text"
            value={name}
            onChange={(e) => { setName(e.target.value); }}
            required
            placeholder="Your name"
            style={{ width: '100%', padding: 'var(--spacing-2) var(--spacing-3)', background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border-default)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', fontSize: 'var(--text-sm)', outline: 'none' }}
          />
        </div>
        <div>
          <label style={{ display: 'block', fontSize: 'var(--text-sm)', fontWeight: 500, color: 'var(--color-text-secondary)', marginBottom: 'var(--spacing-1)' }}>Email</label>
          <input
            type="email"
            value={email}
            onChange={(e) => { setEmail(e.target.value); }}
            required
            placeholder="you@example.com"
            style={{ width: '100%', padding: 'var(--spacing-2) var(--spacing-3)', background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border-default)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', fontSize: 'var(--text-sm)', outline: 'none' }}
          />
        </div>
        <div>
          <label style={{ display: 'block', fontSize: 'var(--text-sm)', fontWeight: 500, color: 'var(--color-text-secondary)', marginBottom: 'var(--spacing-1)' }}>Password</label>
          <input
            type="password"
            value={password}
            onChange={(e) => { setPassword(e.target.value); }}
            required
            minLength={MIN_PASSWORD_LENGTH}
            placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
            style={{ width: '100%', padding: 'var(--spacing-2) var(--spacing-3)', background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border-default)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', fontSize: 'var(--text-sm)', outline: 'none' }}
          />
        </div>
        <button
          type="submit"
          disabled={loading}
          style={{ width: '100%', padding: 'var(--spacing-2) var(--spacing-4)', background: 'var(--color-brand-400)', color: '#000', border: 'none', borderRadius: 'var(--radius-md)', cursor: loading ? 'not-allowed' : 'pointer', fontSize: 'var(--text-sm)', fontWeight: 600, opacity: loading ? 0.6 : 1 }}
        >
          {loading ? 'Creating account...' : 'Create Account'}
        </button>
      </form>
      {onLoginClick && (
        <p style={{ marginTop: 'var(--spacing-6)', textAlign: 'center', fontSize: 'var(--text-sm)', color: 'var(--color-text-secondary)' }}>
          Already have an account?{' '}
          <button onClick={onLoginClick} style={{ background: 'none', border: 'none', color: 'var(--color-brand-400)', cursor: 'pointer', fontSize: 'var(--text-sm)', fontWeight: 500, padding: 0, textDecoration: 'underline' }}>
            Sign in
          </button>
        </p>
      )}
    </div>
  );
}
