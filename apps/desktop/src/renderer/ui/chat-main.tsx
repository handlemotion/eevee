import { createRoot } from 'react-dom/client';
import { ChatApp } from './ChatApp';
import './theme.css';

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<ChatApp />);
}
