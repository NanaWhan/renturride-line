import { Environment, Lightformer, MeshReflectorMaterial } from '@react-three/drei';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { useRef } from 'react';
import * as THREE from 'three';
import type { DemoSceneState, LiveCallSnapshot } from '../types';
import { AiRelay } from './AiRelay';
import { SmartphoneModel } from './SmartphoneModel';

export interface DualPhoneSceneProps {
  sceneState: DemoSceneState;
  liveSnapshot: LiveCallSnapshot;
  isPreview: boolean;
  reducedMotion: boolean;
}

const PHONE_X = 2.5;
const PHONE_Y = 0.42;
const FLOOR_Y = -1.36;
const FOV = 28;

function CameraRig({ reducedMotion }: { reducedMotion: boolean }) {
  const { size } = useThree();
  const target = useRef(new THREE.Vector3());
  useFrame((state, delta) => {
    const dt = Math.min(delta, 0.05);
    const aspect = size.width / Math.max(size.height, 1);
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
    const needW = 7.3;
    const needH = 4.3;
    const dist = Math.max(needH / (2 * tanHalf), needW / (2 * tanHalf * aspect));
    const px = reducedMotion ? 0 : state.pointer.x * 0.18;
    const py = reducedMotion ? 0 : state.pointer.y * 0.08;
    target.current.set(px, 0.62 + py, dist);
    state.camera.position.lerp(target.current, Math.min(1, dt * 3));
    state.camera.lookAt(0, 0.2, 0);
  });
  return null;
}

export function DualPhoneScene({ sceneState, liveSnapshot, isPreview, reducedMotion }: DualPhoneSceneProps) {
  return (
    <Canvas
      dpr={[1, 1.75]}
      gl={{ antialias: true, powerPreference: 'high-performance', toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.05 }}
      camera={{ position: [0, 0.62, 10], fov: FOV, near: 0.1, far: 60 }}
      style={{ width: '100%', height: '100%', display: 'block' }}
    >
      <color attach="background" args={['#0c0d0d']} />
      <fog attach="fog" args={['#0c0d0d', 11, 22]} />

      <ambientLight intensity={0.12} />
      <spotLight position={[0, 6, 5]} angle={0.6} penumbra={1} intensity={28} color="#f2eee6" />
      <spotLight position={[-6, 2, 2]} angle={0.5} penumbra={1} intensity={10} color="#f2eee6" />
      <spotLight position={[6, 2, 2]} angle={0.5} penumbra={1} intensity={10} color="#f2eee6" />

      <Environment resolution={512} frames={1}>
        <Lightformer
          form="rect"
          intensity={3.2}
          position={[0, 4.8, 3]}
          rotation={[Math.PI / 2.4, 0, 0]}
          scale={[9, 2.4, 1]}
          color="#f2eee6"
        />
        <Lightformer
          form="rect"
          intensity={4.4}
          position={[-5.5, 0.5, 1.5]}
          rotation={[0, Math.PI / 2.3, 0]}
          scale={[0.5, 7, 1]}
          color="#ffffff"
        />
        <Lightformer
          form="rect"
          intensity={4.4}
          position={[5.5, 0.5, 1.5]}
          rotation={[0, -Math.PI / 2.3, 0]}
          scale={[0.5, 7, 1]}
          color="#ffffff"
        />
        <Lightformer form="rect" intensity={0.75} position={[0, -3, 2]} rotation={[-Math.PI / 2, 0, 0]} scale={[8, 3, 1]} color="#2a5c48" />
      </Environment>

      <SmartphoneModel
        position={[-PHONE_X, PHONE_Y, 0]}
        rotationY={0.34}
        role="renter"
        sceneState={sceneState}
        renterDomState={liveSnapshot.renterDomState}
        ownerDomState={liveSnapshot.ownerDomState}
        statusText={liveSnapshot.renterStatus}
        paymentText={liveSnapshot.paymentStatus}
        isPreview={isPreview}
        reducedMotion={reducedMotion}
      />
      <SmartphoneModel
        position={[PHONE_X, PHONE_Y, 0]}
        rotationY={-0.34}
        role="owner"
        sceneState={sceneState}
        renterDomState={liveSnapshot.renterDomState}
        ownerDomState={liveSnapshot.ownerDomState}
        statusText={liveSnapshot.ownerStatus}
        paymentText={liveSnapshot.paymentStatus}
        isPreview={isPreview}
        reducedMotion={reducedMotion}
      />

      <AiRelay sceneState={sceneState} reducedMotion={reducedMotion} span={3.3} y={PHONE_Y + 0.05} />

      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, FLOOR_Y, 0]}>
        <planeGeometry args={[40, 20]} />
        <MeshReflectorMaterial
          resolution={768}
          mirror={0.65}
          blur={[320, 96]}
          mixBlur={1.0}
          mixStrength={3.0}
          depthScale={0.8}
          minDepthThreshold={0.6}
          maxDepthThreshold={1.2}
          roughness={0.62}
          metalness={0.45}
          color="#131515"
        />
      </mesh>

      <CameraRig reducedMotion={reducedMotion} />
    </Canvas>
  );
}
