import './utils/storageKeys'; // first: brings in old billarr-* storage values before anything reads them
import React from 'react';
import ReactDOM from 'react-dom/client';
// Fonts are bundled, not fetched from Google: Billkeep is self-hosted (DESIGN.md).
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import '@fontsource/instrument-serif/400.css';
import './index.css';
import App from './App';

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
