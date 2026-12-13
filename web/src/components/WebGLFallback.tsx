import { motion } from 'motion/react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import type { DemoSceneState } from '../types';

export function hasWebGLSupport(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return Boolean(window.WebGLRenderingContext && (canvas.getContext('webgl2') || canvas.getContext('webgl')));
  } catch {
    return false;
  }
}

export function StaticFallbackStage({ sceneState }: { sceneState: DemoSceneState }) {
  const renterOn = sceneState !== 'idle';
  const ownerRinging = sceneState === 'owner_ringing';
  const confirmed = sceneState === 'payment_ready';

  return (
    <div className="fallback-stage" role="img" aria-label="RentUrRide Line dual-phone relay diagram">
      <div className={`fb-phone ${renterOn ? 'is-active' : ''}`}>
        <span>Renter</span>
      </div>
      <div className={`fb-arc ${renterOn ? 'is-emerald' : ''}`} />
      <motion.div
        className={`fb-core ${confirmed ? 'is-confirmed' : ownerRinging ? 'is-amber' : renterOn ? 'is-emerald' : ''}`}
        animate={{ scale: sceneState === 'idle' ? 1 : [1, 1.08, 1] }}
        transition={{ repeat: Infinity, duration: ownerRinging ? 0.9 : 2.1 }}
      >
        <span>AI</span>
      </motion.div>
      <div className={`fb-arc ${confirmed ? 'is-emerald' : ownerRinging ? 'is-amber' : ''}`} />
      <div className={`fb-phone ${confirmed ? 'is-active' : ownerRinging ? 'is-ringing' : ''}`}>
        <span>Owner</span>
      </div>
    </div>
  );
}

interface BoundaryProps {
  sceneState: DemoSceneState;
  children: ReactNode;
}

interface BoundaryState {
  failed: boolean;
}

export class SceneErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Fallback renders cleanly without affecting Twilio controls.
  }

  render() {
    if (this.state.failed) {
      return <StaticFallbackStage sceneState={this.props.sceneState} />;
    }
    return this.props.children;
  }
}
