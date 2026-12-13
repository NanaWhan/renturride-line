import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DemoSceneApp } from './DemoSceneApp';
import './scene.css';

const mountNode = document.getElementById('scene-stage');
if (mountNode) {
  createRoot(mountNode).render(
    <StrictMode>
      <DemoSceneApp />
    </StrictMode>,
  );
}
