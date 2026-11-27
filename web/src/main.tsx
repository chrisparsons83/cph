import { QueryClient } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App, createAppRouter } from './app.tsx';
import { PaletteSwitcher } from './components/palette-switcher.prototype.tsx';
import './styles.css';

const root = document.getElementById('root');
if (root === null) {
  throw new Error('index.html has no #root');
}

createRoot(root).render(
  <StrictMode>
    <App router={createAppRouter()} queryClient={new QueryClient()} />
    {(import.meta as { env?: { DEV?: boolean } }).env?.DEV && <PaletteSwitcher />}
  </StrictMode>,
);
