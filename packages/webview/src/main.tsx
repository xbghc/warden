import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AcpAction, AcpModel } from '@warden/shared';
import { AcpApp } from './acp';
import { bridge } from './bridge';
import './styles.css';

function App() {
  const [view, setView] = useState<{ type: 'acp-model'; model: AcpModel } | { type: 'acp-empty' }>();
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.data?.type === 'acp-model' || event.data?.type === 'acp-empty') setView(event.data);
    };
    window.addEventListener('message', receive);
    bridge.ready();
    return () => window.removeEventListener('message', receive);
  }, []);
  // A stable sender lets memoized transcript rows skip re-rendering on every streamed model.
  const latest = useRef(view);
  latest.current = view;
  const sendAcp = useCallback((action: AcpAction) => {
    if (latest.current?.type === 'acp-model') bridge.acpAction(latest.current.model, action);
  }, []);
  if (!view || view.type === 'acp-empty') return <main />;
  return <AcpApp key={view.model.panelId} model={view.model} send={sendAcp} />;
}
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
