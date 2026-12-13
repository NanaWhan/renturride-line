import { motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { DualPhoneScene } from './components/DualPhoneScene';
import { hasWebGLSupport, SceneErrorBoundary, StaticFallbackStage } from './components/WebGLFallback';
import { DEMO_STATES, metaForState, type DemoSceneState } from './types';
import { useLiveCallSync } from './useLiveCallSync';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function DemoSceneApp() {
  const liveSnapshot = useLiveCallSync();
  const { liveState, isLiveCall } = liveSnapshot;
  const [previewState, setPreviewState] = useState<DemoSceneState | null>(null);
  const [webglReady] = useState<boolean>(() => hasWebGLSupport());
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => prefersReducedMotion());

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (isLiveCall) setPreviewState(null);
  }, [isLiveCall, liveState]);

  const activeState: DemoSceneState = previewState ?? liveState;
  const meta = metaForState(activeState);
  const showingPreview = previewState !== null;

  useEffect(() => {
    document.body.dataset.sceneState = activeState;
    document.body.dataset.previewMode = showingPreview ? 'preview' : 'live';
  }, [activeState, showingPreview]);

  return (
    <div className="stage">
      <div className="stage-canvas">
        {webglReady ? (
          <SceneErrorBoundary sceneState={activeState}>
            <DualPhoneScene sceneState={activeState} liveSnapshot={liveSnapshot} isPreview={showingPreview} reducedMotion={reducedMotion} />
          </SceneErrorBoundary>
        ) : (
          <StaticFallbackStage sceneState={activeState} />
        )}
      </div>

      <nav className="stepper" aria-label="Call steps">
        <ol className="stepper-track">
          {DEMO_STATES.map((item) => {
            const selected = activeState === item.id;
            const passed = item.step < meta.step;
            return (
              <li key={item.id} className={`step ${selected ? 'is-current' : ''} ${passed ? 'is-passed' : ''} tone-${item.accent}`}>
                <button type="button" aria-pressed={selected} onClick={() => setPreviewState(item.id)}>
                  <span className="step-num">{item.step}</span>
                  <span className="step-label">{item.label}</span>
                </button>
              </li>
            );
          })}
        </ol>
        <motion.p
          key={activeState}
          className="stepper-caption"
          initial={reducedMotion ? false : { opacity: 0.35, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, ease: 'easeOut' }}
        >
          {meta.caption}
        </motion.p>
        <p className="stepper-mode">
          {showingPreview ? (
            <>
              Preview only. Nothing is called or charged.{' '}
              <button type="button" className="stepper-reset" onClick={() => setPreviewState(null)}>
                {isLiveCall ? 'Back to live call' : 'Clear preview'}
              </button>
            </>
          ) : isLiveCall ? (
            'Following your live call.'
          ) : (
            'Tap a step to preview it.'
          )}
        </p>
      </nav>
    </div>
  );
}
