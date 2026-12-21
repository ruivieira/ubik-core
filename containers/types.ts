/**
 * Types describing container image references and registry inspection results.
 *
 * The single home for these interfaces, shared by every project that inspects
 * images in a container registry.
 */

export interface ImageReference {
  registry: string;
  repository: string;
  reference: string;
  referenceType: "tag" | "digest";
}

export interface LayerMetadata {
  digest: string;
  size: number;
  mediaType: string;
}

export interface ImageMetadata {
  exists: true;
  requested: string;
  registry: string;
  repository: string;
  reference: string;
  referenceType: "tag" | "digest";
  digest: string | null;
  mediaType: string;
  manifestKind: "image" | "index";
  platform?: { os?: string; architecture?: string; variant?: string };
  created?: string;
  architecture?: string;
  os?: string;
  configDigest?: string;
  configSize?: number;
  config?: { user?: string; entrypoint?: string[]; cmd?: string[]; labels?: Record<string, string> };
  repoTags?: string[];
  layers?: LayerMetadata[];
  manifests?: Array<{ digest: string; mediaType: string; size: number; platform?: ImageMetadata["platform"] }>;
}

export interface MissingImage {
  exists: false;
  requested: string;
  status: number;
  message: string;
}

export type InspectResult = ImageMetadata | MissingImage;

export type InspectImageInput = {
  image: string | string[];
};

export type InspectionFailure = MissingImage;

export type InspectionOutcome = InspectResult;
