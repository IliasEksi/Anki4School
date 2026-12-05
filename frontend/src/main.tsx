import './bridge.css';
import React from 'react';
import ReactDOM from 'react-dom/client';
import PcApp from './PcApp';
import PhoneApp from './PhoneApp';

// The PC tab (/) reaches Anki; the phone (/phone, opened from the pairing QR
// code) only takes photos.
const App = window.location.pathname.replace(/\/+$/, '') === '/phone' ? PhoneApp : PcApp;

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
