import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/anek-telugu/standard.css';
import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';
import './cinema.css';
import './trip.css';
import './follow.css';
import App from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
