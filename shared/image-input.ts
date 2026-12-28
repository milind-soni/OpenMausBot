export interface ImageInputModel {
  id: string;
  imageInput?: false;
  local?: { vision?: boolean };
}

/** Unlisted capabilities are common on custom endpoints. Only a known negative rules a model out. */
export function allowsImageInput(model: ImageInputModel | undefined): boolean {
  return model?.imageInput !== false && model?.local?.vision !== false;
}
