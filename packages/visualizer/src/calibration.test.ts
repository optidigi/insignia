import { expect, it } from 'vitest';
import { centimetres } from './fit.js';
import { calibratedDimensions, printAreaMm } from './geometry.js';

it('projects calibrated image dimensions into production centimetres without using viewport pixels', () => {
  const calibration = {
    imageWidth: 1000,
    imageHeight: 1200,
    a: { x: 0.2, y: 0.5 },
    b: { x: 0.8, y: 0.5 },
    distanceCm: 30,
  };
  const dimensions = calibratedDimensions(calibration, { width: 0.2, height: 0.2 });
  // Source-image geometry is floating point; production snapshots choose a fixed millimetre precision.
  expect(dimensions?.widthCm).toBeCloseTo(10, 10);
  expect(dimensions?.heightCm).toBeCloseTo(12, 10);
  expect(dimensions?.pixelsPerCm).toBeCloseTo(20, 10);
  expect(calibratedDimensions({ ...calibration, b: calibration.a }, { width: 0.2, height: 0.2 })).toBeNull();
  expect(calibratedDimensions(calibration, { width: 0, height: 0.2 })).toBeNull();
});

it('gives a decoration size its real size only from a measurement of the photo shown', () => {
  const photo = { imageUrl: 'mug', imageWidth: 1000, imageHeight: 1200 };
  const calibration = { ...photo, a: { x: 0.2, y: 0.5 }, b: { x: 0.8, y: 0.5 }, distanceCm: 30 };
  const rect = { width: 0.2, height: 0.2 };
  const measured = { ...photo, calibration };
  expect(printAreaMm(measured, rect, 100)).toEqual({ width: 100, height: 120 });
  expect(printAreaMm(measured, rect, 75)).toEqual({ width: 75, height: 90 });
  expect(printAreaMm(measured, rect, 75, 40)).toEqual({ width: 75, height: 48 });
  expect(printAreaMm(photo, rect, 75)).toBeNull();
  expect(printAreaMm({ ...measured, imageUrl: 'new' }, rect, 75)).toBeNull();
  expect(printAreaMm({ ...measured, imageWidth: 900 }, rect, 75)).toBeNull();
  for (const percent of [0, -5, 100.1, 101, Number.NaN]) expect(printAreaMm(measured, rect, percent)).toBeNull();
});

it('writes a printed size in centimetres', () => {
  expect(centimetres({ width: 48.2, height: 40.9 }, 'en')).toBe('4.8 × 4.1');
  expect(centimetres({ width: 300, height: 244.9 }, 'de')).toBe('30 × 24,5');
  expect(centimetres({ width: 3, height: 4 }, 'en')).toBe('0.3 × 0.4');
  expect(centimetres({ width: 0.4, height: 40 }, 'en')).toBe('');
  expect(centimetres({ width: 48.2, height: 40.9 }, 'en', 5)).toBe('5 × 4');
});
