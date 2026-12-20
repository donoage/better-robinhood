import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
// Fonts are bundled locally (no external network calls). Geist / Azeret Mono are the
// primary families in the cockpit theme; other names in the stacks are local fallbacks.
import '@fontsource/geist/400.css';
import '@fontsource/geist/500.css';
import '@fontsource/geist/600.css';
import '@fontsource/geist/700.css';
import '@fontsource/azeret-mono/400.css';
import '@fontsource/azeret-mono/500.css';
import '@fontsource/azeret-mono/600.css';
import '@fontsource/azeret-mono/700.css';
import './styles/cockpit.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
