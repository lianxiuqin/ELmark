import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/typora-light.css';
import './styles/syntax-inline.css';
import './styles/syntax-block.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
