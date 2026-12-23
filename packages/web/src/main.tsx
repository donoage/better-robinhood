import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
// Fonts are bundled locally (no external network calls). Geist / Azeret Mono are the
// primary families in the cockpit theme; other names in the stacks are local fallbacks.
import '@fontsource/geist/latin-400.css';
import '@fontsource/geist/latin-500.css';
import '@fontsource/geist/latin-600.css';
import '@fontsource/geist/latin-700.css';
import '@fontsource/azeret-mono/latin-400.css';
import '@fontsource/azeret-mono/latin-500.css';
import '@fontsource/azeret-mono/latin-600.css';
import '@fontsource/azeret-mono/latin-700.css';
import './styles/cockpit.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
