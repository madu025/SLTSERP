'use client';

import { FormEvent, useEffect, useState } from 'react';
import RoleGuard from '@/components/RoleGuard';
import Sidebar from '@/components/Sidebar';
import Header from '@/components/Header';
import { KeyRound, Save } from 'lucide-react';
import { toast } from 'sonner';

interface PortalStatus {
  username: string;
  usertype: string;
  source: 'database' | 'environment' | null;
  lastLogin: { ok: boolean; at: string; message: string } | null;
}

export default function SltPortalLoginPage() {
  const [status, setStatus] = useState<PortalStatus | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [usertype, setUsertype] = useState('SLTS');
  const [saving, setSaving] = useState(false);

  const show = (data: PortalStatus) => {
    setStatus(data);
    setUsername(data.username);
    setUsertype(data.usertype);
  };

  useEffect(() => {
    fetch('/api/admin/system/slt-portal')
      .then(async (res) => {
        if (!res.ok) throw new Error('load failed');
        show((await res.json()).data);
      })
      .catch(() => toast.error('Could not load the SLT portal login.'));
  }, []);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/admin/system/slt-portal', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, usertype })
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error?.message || json.error || json.message || 'Failed to save');
      show(json.data);
      setPassword('');
      toast.success('Signed in to the SLT portal and saved.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const field = 'w-full px-3 py-2 border rounded-lg text-slate-900 bg-white focus:ring-2 focus:ring-indigo-500';

  return (
    <RoleGuard>
      <div className="flex h-screen bg-slate-50 overflow-hidden">
        <Sidebar />
        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <Header />
          <main className="flex-1 overflow-y-auto p-6">
            <div className="max-w-2xl mx-auto space-y-6">
              <div className="bg-white p-6 rounded-xl border shadow-sm">
                <h1 className="text-2xl font-bold text-slate-800 flex items-center gap-2">
                  <KeyRound className="w-6 h-6 text-indigo-600" />
                  SLT Portal Login
                </h1>
                <p className="text-slate-600 text-sm mt-1">
                  The server signs in to the SLT portal (i-Shamp) with this login to look up returns and orders missing from the worklist.
                </p>
                {status && (
                  <div className="mt-4 text-sm text-slate-700 space-y-1">
                    <p>
                      Login in use:{' '}
                      <b>{status.source === 'database' ? 'saved on this page' : status.source === 'environment' ? 'set on the server' : 'none'}</b>
                    </p>
                    {status.lastLogin && (
                      <p className={status.lastLogin.ok ? 'text-emerald-700' : 'text-red-700 font-semibold'}>
                        {status.lastLogin.message} ({new Date(status.lastLogin.at).toLocaleString()})
                      </p>
                    )}
                  </div>
                )}
              </div>

              <form onSubmit={onSubmit} className="bg-white rounded-xl shadow-sm border p-6 space-y-4">
                <label className="block space-y-1">
                  <span className="text-sm font-medium text-slate-700">Username</span>
                  <input className={field} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" required />
                </label>
                <label className="block space-y-1">
                  <span className="text-sm font-medium text-slate-700">Password</span>
                  <input className={field} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
                </label>
                <label className="block space-y-1">
                  <span className="text-sm font-medium text-slate-700">Contractor (as chosen on the portal login page)</span>
                  <input className={field} value={usertype} onChange={(e) => setUsertype(e.target.value)} required />
                </label>
                <p className="text-xs text-slate-500">
                  The login is tested against the portal first and saved only if it is accepted. The password is stored encrypted and is never shown.
                </p>
                <div className="flex justify-end">
                  <button type="submit" disabled={saving} className="bg-indigo-600 hover:bg-indigo-700 text-white px-6 py-2.5 rounded-lg font-medium flex items-center gap-2 disabled:opacity-50">
                    <Save className="w-4 h-4" />
                    {saving ? 'Testing...' : 'Test and save'}
                  </button>
                </div>
              </form>
            </div>
          </main>
        </div>
      </div>
    </RoleGuard>
  );
}
