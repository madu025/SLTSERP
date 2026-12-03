'use client';

import { FormEvent, useEffect, useState } from 'react';
import { Plus, Save, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import RoleGuard from '@/components/RoleGuard';
import Sidebar from '@/components/Sidebar';
import Header from '@/components/Header';
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import { composePoleTag, type PoleManufacturer } from '@/lib/pole-tag';

const API = '/api/admin/system/pole-manufacturers';

export default function PoleManufacturersPage() {
  const [makers, setMakers] = useState<PoleManufacturer[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch(API)
      .then(async (res) => {
        if (!res.ok) throw new Error('load failed');
        setMakers((await res.json()).data);
        setLoaded(true);
      })
      .catch(() => toast.error('Could not load the pole manufacturers.'));
  }, []);

  const change = (index: number, field: keyof PoleManufacturer, value: string) =>
    setMakers(makers.map((m, i) => (i === index ? { ...m, [field]: value } : m)));

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const res = await fetch(API, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ makers }) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error?.message || json.error || json.message || 'Failed to save');
      setMakers(json.data);
      toast.success('Pole manufacturers saved.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const field = 'w-full px-3 py-2 border rounded-lg text-slate-900 bg-white focus:ring-2 focus:ring-indigo-500';

  return (
    <RoleGuard permissionId={RBAC_PERMISSIONS.ADMIN_RBAC}>
      <div className="flex h-screen bg-slate-50 overflow-hidden">
        <Sidebar />
        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <Header />
          <main className="flex-1 overflow-y-auto p-6">
            <div className="max-w-2xl mx-auto space-y-6">
              <div className="bg-white p-6 rounded-xl border shadow-sm">
                <h1 className="text-2xl font-bold text-slate-900">Pole Manufacturers</h1>
                <p className="text-slate-700 text-sm mt-1">
                  The manufacturers who make poles (not the contractors who do the service orders), with the first part of their pole tags. On order completion the user picks the
                  prefix and types the number: SLT-NES and 3263 give SLT-NES-3263-LL.
                </p>
              </div>

              <form onSubmit={onSubmit} className="bg-white rounded-xl shadow-sm border p-6 space-y-3">
                {makers.map((maker, i) => (
                  <div key={i} className="flex flex-wrap items-end gap-3">
                    <label className="flex-1 min-w-[180px] space-y-1">
                      <span className="text-sm font-medium text-slate-700">Manufacturer</span>
                      <input className={field} value={maker.name} onChange={(e) => change(i, 'name', e.target.value)} required />
                    </label>
                    <label className="w-40 space-y-1">
                      <span className="text-sm font-medium text-slate-700">Prefix</span>
                      <input className={`${field} font-mono uppercase`} value={maker.prefix} placeholder="SLT-NES" onChange={(e) => change(i, 'prefix', e.target.value.toUpperCase())} required />
                    </label>
                    <span className="pb-2 text-xs font-mono text-slate-700 w-36">{maker.prefix && composePoleTag(maker.prefix, '1234')}</span>
                    <button type="button" aria-label="Remove manufacturer" onClick={() => setMakers(makers.filter((_, x) => x !== i))} className="mb-1 p-2 rounded text-slate-600 hover:bg-red-50 hover:text-red-700">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
                {loaded && makers.length === 0 && <p className="text-sm text-slate-700">No pole manufacturers yet.</p>}
                <div className="flex justify-between pt-2">
                  <button type="button" onClick={() => setMakers([...makers, { name: '', prefix: '' }])} className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border text-sm font-medium text-slate-800 hover:bg-slate-100">
                    <Plus className="w-4 h-4" />Add manufacturer
                  </button>
                  <button type="submit" disabled={saving || !loaded} className="bg-indigo-600 hover:bg-indigo-700 text-white px-6 py-2.5 rounded-lg font-medium flex items-center gap-2 disabled:opacity-50">
                    <Save className="w-4 h-4" />{saving ? 'Saving...' : 'Save'}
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
