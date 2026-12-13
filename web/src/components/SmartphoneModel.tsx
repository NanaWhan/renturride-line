import { RoundedBox } from '@react-three/drei';
import { useFrame } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import type { DemoSceneState, OwnerDomState, RenterDomState } from '../types';
import { createPhoneScreenCanvas } from './phoneScreenTexture';

export interface SmartphoneModelProps {
  position: [number, number, number];
  rotationY: number;
  role: 'renter' | 'owner';
  sceneState: DemoSceneState;
  renterDomState: RenterDomState;
  ownerDomState: OwnerDomState;
  statusText: string;
  paymentText: string;
  isPreview: boolean;
  reducedMotion: boolean;
}

const BODY_W = 1.5;
const BODY_H = 3.1;
const BEVEL = 0.036;
const CORE_DEPTH = 0.08;
const FRONT_Z = CORE_DEPTH / 2 + BEVEL;
const SCREEN_H = 2.94;
const SCREEN_W = SCREEN_H * (720 / 1556);

function roundedRect(width: number, height: number, radius: number): THREE.Shape {
  const s = new THREE.Shape();
  const x = -width / 2;
  const y = -height / 2;
  s.moveTo(x + radius, y);
  s.lineTo(x + width - radius, y);
  s.absarc(x + width - radius, y + radius, radius, -Math.PI / 2, 0, false);
  s.lineTo(x + width, y + height - radius);
  s.absarc(x + width - radius, y + height - radius, radius, 0, Math.PI / 2, false);
  s.lineTo(x + radius, y + height);
  s.absarc(x + radius, y + height - radius, radius, Math.PI / 2, Math.PI, false);
  s.lineTo(x, y + radius);
  s.absarc(x + radius, y + radius, radius, Math.PI, Math.PI * 1.5, false);
  return s;
}

function planarUv(geo: THREE.BufferGeometry, width: number, height: number): void {
  const pos = geo.attributes.position;
  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uvs[i * 2] = (pos.getX(i) + width / 2) / width;
    uvs[i * 2 + 1] = (pos.getY(i) + height / 2) / height;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

function isPhoneActive(
  role: 'renter' | 'owner',
  state: DemoSceneState,
  renterDomState: RenterDomState,
  ownerDomState: OwnerDomState,
  isPreview: boolean,
): boolean {
  if (!isPreview) {
    return role === 'renter'
      ? renterDomState !== 'idle' || state === 'payment_ready'
      : ownerDomState !== 'idle' || state === 'payment_ready';
  }
  if (role === 'renter') return state !== 'idle';
  return state === 'owner_ringing' || state === 'payment_ready';
}

export function SmartphoneModel({
  position,
  rotationY,
  role,
  sceneState,
  renterDomState,
  ownerDomState,
  statusText,
  paymentText,
  isPreview,
  reducedMotion,
}: SmartphoneModelProps) {
  const groupRef = useRef<THREE.Group>(null);
  const screenMatRef = useRef<THREE.MeshPhysicalMaterial>(null);
  const lastDrawRef = useRef(-1);
  const stateStartRef = useRef(0);
  const callStartRef = useRef<number | null>(null);
  const dirtyRef = useRef(true);
  const clockRef = useRef(0);

  const screen = useMemo(() => createPhoneScreenCanvas(), []);

  const { bodyGeo, glassGeo, screenGeo } = useMemo(() => {
    const body = new THREE.ExtrudeGeometry(roundedRect(BODY_W - BEVEL * 2, BODY_H - BEVEL * 2, 0.22), {
      depth: CORE_DEPTH,
      bevelEnabled: true,
      bevelThickness: BEVEL,
      bevelSize: BEVEL,
      bevelSegments: 10,
      curveSegments: 40,
    });
    body.center();
    const glass = new THREE.ShapeGeometry(roundedRect(BODY_W - BEVEL * 2, BODY_H - BEVEL * 2, 0.22), 40);
    const scr = new THREE.ShapeGeometry(roundedRect(SCREEN_W, SCREEN_H, 0.19), 40);
    planarUv(scr, SCREEN_W, SCREEN_H);
    return { bodyGeo: body, glassGeo: glass, screenGeo: scr };
  }, []);

  useEffect(() => {
    return () => {
      bodyGeo.dispose();
      glassGeo.dispose();
      screenGeo.dispose();
      screen.dispose();
    };
  }, [bodyGeo, glassGeo, screenGeo, screen]);

  const active = isPhoneActive(role, sceneState, renterDomState, ownerDomState, isPreview);
  const ringing =
    (role === 'owner' && (isPreview ? sceneState === 'owner_ringing' : ownerDomState === 'ringing')) ||
    (role === 'renter' && !isPreview && renterDomState === 'ringing');

  useEffect(() => {
    stateStartRef.current = clockRef.current;
    if (role === 'renter') {
      if (!active) callStartRef.current = null;
      else callStartRef.current ??= clockRef.current;
    }
    dirtyRef.current = true;
  }, [role, sceneState, renterDomState, ownerDomState, statusText, paymentText, isPreview, active]);

  useEffect(() => {
    let cancelled = false;
    void document.fonts.ready.then(() => {
      if (!cancelled) dirtyRef.current = true;
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useFrame((state, delta) => {
    const t = state.clock.getElapsedTime();
    clockRef.current = t;
    const dt = Math.min(delta, 0.05);
    const interval = reducedMotion ? 1 : active ? 1 / 24 : 1 / 10;
    if (dirtyRef.current || t - lastDrawRef.current >= interval) {
      lastDrawRef.current = t;
      dirtyRef.current = false;
      screen.draw({
        role,
        sceneState,
        renterDomState,
        ownerDomState,
        statusText,
        paymentText,
        isPreview,
        timeSec: reducedMotion ? 0 : t,
        elapsedSec: callStartRef.current === null ? 0 : t - callStartRef.current,
        stateSec: reducedMotion ? 10 : t - stateStartRef.current,
      });
    }

    const g = groupRef.current;
    if (g) {
      const bob = reducedMotion ? 0 : Math.sin(t * 0.7 + (role === 'renter' ? 0 : 2)) * 0.025;
      const forward = active ? 0.18 : 0;
      g.position.y = THREE.MathUtils.lerp(g.position.y, position[1] + bob, dt * 4);
      g.position.z = THREE.MathUtils.lerp(g.position.z, position[2] + forward, dt * 3);
      const buzzOn = ringing && !reducedMotion && t % 1.4 < 0.55;
      const buzz = buzzOn ? Math.sin(t * 90) * 0.012 : 0;
      g.rotation.z = THREE.MathUtils.lerp(g.rotation.z, buzz, buzzOn ? 1 : dt * 10);
      const turn = active ? rotationY * 0.82 : rotationY;
      g.rotation.y = THREE.MathUtils.lerp(g.rotation.y, turn, dt * 3);
    }

    if (screenMatRef.current) {
      const target = active ? 1.0 : 0.82;
      screenMatRef.current.emissiveIntensity = THREE.MathUtils.lerp(screenMatRef.current.emissiveIntensity, target, dt * 4);
    }
  });

  const side = BODY_W / 2;

  return (
    <group ref={groupRef} position={position} rotation={[-0.04, rotationY, 0]}>
      <mesh geometry={bodyGeo}>
        <meshPhysicalMaterial
          color="#6a6c6e"
          metalness={1}
          roughness={0.27}
          clearcoat={0.4}
          clearcoatRoughness={0.3}
          envMapIntensity={1.35}
        />
      </mesh>

      <mesh geometry={glassGeo} position={[0, 0, FRONT_Z + 0.0008]}>
        <meshPhysicalMaterial
          color="#020203"
          metalness={0}
          roughness={0.08}
          clearcoat={1}
          clearcoatRoughness={0.04}
          envMapIntensity={1.2}
        />
      </mesh>

      <mesh geometry={screenGeo} position={[0, 0, FRONT_Z + 0.0016]}>
        <meshPhysicalMaterial
          ref={screenMatRef}
          color="#000000"
          emissive="#ffffff"
          emissiveMap={screen.texture}
          emissiveIntensity={0.82}
          roughness={0.06}
          metalness={0}
          clearcoat={0.65}
          clearcoatRoughness={0.05}
          envMapIntensity={0.2}
          toneMapped={false}
        />
      </mesh>

      <mesh position={[0.088, SCREEN_H / 2 - (73 / 1556) * SCREEN_H, FRONT_Z + 0.0024]}>
        <circleGeometry args={[0.024, 32]} />
        <meshPhysicalMaterial color="#0b1424" metalness={0.7} roughness={0.12} clearcoat={1} />
      </mesh>

      <RoundedBox args={[0.03, 0.15, 0.06]} radius={0.012} smoothness={4} position={[-side - 0.006, 1.0, 0]}>
        <meshStandardMaterial color="#5e6062" metalness={1} roughness={0.3} />
      </RoundedBox>
      <RoundedBox args={[0.03, 0.3, 0.06]} radius={0.012} smoothness={4} position={[-side - 0.006, 0.66, 0]}>
        <meshStandardMaterial color="#5e6062" metalness={1} roughness={0.3} />
      </RoundedBox>
      <RoundedBox args={[0.03, 0.3, 0.06]} radius={0.012} smoothness={4} position={[-side - 0.006, 0.28, 0]}>
        <meshStandardMaterial color="#5e6062" metalness={1} roughness={0.3} />
      </RoundedBox>
      <RoundedBox args={[0.03, 0.46, 0.06]} radius={0.012} smoothness={4} position={[side + 0.006, 0.6, 0]}>
        <meshStandardMaterial color="#5e6062" metalness={1} roughness={0.3} />
      </RoundedBox>
      <RoundedBox args={[0.022, 0.24, 0.05]} radius={0.01} smoothness={4} position={[side + 0.004, -0.48, 0]}>
        <meshPhysicalMaterial color="#1a1c1e" metalness={0.4} roughness={0.08} clearcoat={1} />
      </RoundedBox>

      {[-1, 1].map((sx) =>
        [-1.22, 1.22].map((y) => (
          <mesh key={`${String(sx)}-${String(y)}`} position={[sx * (side + 0.001), y, 0]}>
            <boxGeometry args={[0.006, 0.018, 0.09]} />
            <meshStandardMaterial color="#2a2b2c" roughness={0.6} />
          </mesh>
        )),
      )}
    </group>
  );
}
