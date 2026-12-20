/**
 * @file ServicesSection.jsx
 * @description Settings section for managing capabilities after setup. Lists each
 * capability with its install status and lets the user add ones skipped in the
 * wizard. Install progress streams in via 'install-progress' events.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useDispatch } from 'react-redux';
import { markServiceInstalled, setServicePath } from '../../store/slices/settings';

const CAPABILITIES = [
  { id: 'chat',   label: 'Chat',   description: 'Talk, write and reason with a local language model.' },
  { id: 'coding', label: 'Coding', description: 'A coding-tuned model for programming help.' },
  { id: 'image',  label: 'Images', description: 'Generate images locally with FLUX via ComfyUI. Large download (~15 GB).' },
  { id: 'voice',  label: 'Voice',  description: 'Speech-to-text and text-to-speech.' },
];

/**
 * @returns {JSX.Element}
 */
export default function ServicesSection() {
  const dispatch = useDispatch();
  const [status, setStatus]       = useState(null);
  const [loadError, setLoadError] = useState('');
  const [installing, setInstalling] = useState(null);
  const [progress, setProgress]   = useState({ percent: 0, message: '' });
  const [installError, setInstallError] = useState('');

  const refresh = useCallback(async () => {
    const result = await window.electronAPI.getCapabilities();
    if (result?.error) setLoadError(result.error);
    else { setStatus(result); setLoadError(''); }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    const offProgress = window.electronAPI.on('install-progress', ({ percent, message } = {}) => {
      setProgress({ percent: percent ?? 0, message: message ?? '' });
    });
    const offError = window.electronAPI.on('install-error', ({ message } = {}) => {
      setInstallError(message ?? 'Install failed');
    });
    const offService = window.electronAPI.on('install-service-complete', ({ service, executablePath } = {}) => {
      dispatch(markServiceInstalled({ service }));
      if (executablePath) dispatch(setServicePath({ service, executablePath }));
    });
    return () => { offProgress(); offError(); offService(); };
  }, [dispatch]);

  async function handleInstall(id) {
    setInstalling(id);
    setInstallError('');
    setProgress({ percent: 0, message: 'Starting…' });
    const result = await window.electronAPI.installCapability(id);
    if (!result?.success) setInstallError((prev) => result?.error || prev || 'Install failed');
    setInstalling(null);
    refresh();
  }

  return (
    <div className="max-w-2xl">
      <h2 className="text-lg font-semibold text-white mb-1">Capabilities</h2>
      <p className="text-sm text-zinc-500 mb-6">
        Add capabilities you skipped during setup. Already-installed components are reused.
      </p>

      {loadError && <ErrorNote text={loadError} />}
      {!status && !loadError && <p className="text-sm text-zinc-500">Checking installed capabilities…</p>}

      {status && (
        <div className="flex flex-col gap-3">
          {CAPABILITIES.map(({ id, label, description }) => {
            const cap = status.capabilities?.[id] ?? {};
            const busy = installing === id;
            return (
              <div key={id} className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-zinc-100">{label}</p>
                    <p className="text-xs text-zinc-500 mt-0.5">{description}</p>
                  </div>
                  <CapabilityAction
                    cap={cap}
                    busy={busy}
                    disabled={Boolean(installing) || status.installing}
                    onInstall={() => handleInstall(id)}
                  />
                </div>

                {busy && (
                  <div className="mt-3">
                    <div className="w-full bg-zinc-800 rounded-full h-1.5 overflow-hidden">
                      <div
                        className="h-full bg-violet-500 rounded-full transition-all duration-300"
                        style={{ width: `${progress.percent}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-zinc-500 mt-1.5 truncate">{progress.message}</p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {installError && <div className="mt-4"><ErrorNote text={installError} /></div>}
    </div>
  );
}

/**
 * Right-hand status badge or Add button for a capability row.
 * @param {{ cap: {installed?: boolean, available?: boolean}, busy: boolean, disabled: boolean, onInstall: () => void }} props
 */
function CapabilityAction({ cap, busy, disabled, onInstall }) {
  if (cap.available === false) {
    return <span className="text-[11px] px-2 py-1 rounded-md bg-zinc-800 text-zinc-500 flex-shrink-0">Coming in v0.2</span>;
  }
  if (cap.installed) {
    return <span className="text-[11px] px-2 py-1 rounded-md bg-green-500/10 text-green-400 border border-green-500/20 flex-shrink-0">Installed</span>;
  }
  return (
    <button
      type="button"
      onClick={onInstall}
      disabled={disabled}
      className="text-xs px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-medium flex-shrink-0 transition-colors"
    >
      {busy ? 'Installing…' : 'Add'}
    </button>
  );
}

/** @param {{ text: string }} props */
function ErrorNote({ text }) {
  return (
    <p className="text-xs text-red-400/90 bg-red-900/20 border border-red-800/30 rounded-lg px-3 py-2">{text}</p>
  );
}
