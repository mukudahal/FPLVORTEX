import { createRoot } from 'react-dom/client';
import App from './App';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import '../brand-kit/design-tokens.css';
import './styles.css';
import '../brand-kit/universal/theme.css';
import '../brand-kit/universal/preview.css';

// Explicit preview; normal website sessions keep their existing theme.
if (new URLSearchParams(window.location.search).get('vortexDesign') === 'universal') {
  document.documentElement.dataset.vortexDesign = 'universal';
}

const container = document.getElementById('root');
if (!container) throw new Error('Root element was not found.');

createRoot(container).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.warn('Service worker registration failed:', error);
    });
  });
}
