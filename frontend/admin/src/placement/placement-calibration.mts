import { type CalibrationImage, type PlacementCalibration, placementCalibrationSchema } from '@insignia/contracts';

export {
  type CalibrationImage,
  type CalibrationPoint,
  type PlacementCalibration,
  placementCalibrationSchema,
} from '@insignia/contracts';

/** Return true only while the calibration still describes the selected source image. */
export function calibrationMatchesImage(calibration: PlacementCalibration, image: CalibrationImage): boolean {
  if (!placementCalibrationSchema.safeParse(calibration).success) return false;
  return (
    calibration.imageUrl === image.imageUrl &&
    calibration.imageWidth === image.imageWidth &&
    calibration.imageHeight === image.imageHeight
  );
}
