import { createRoot } from 'react-dom/client';
import { App } from '../../../../server/src/client/App';
import './theme.css';

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<App />);
}
