import { apiRequest } from "../api/client";
import { prepareImageUpload } from "../utils/prepareImageUpload";

type UploadPolicy = { maxImageUploadBytes: number };
type VendorImageUploader<TResult> = (file: File) => Promise<TResult>;

/** Prepare a Vendor image against the current server policy before handing it to an upload endpoint. */
export async function uploadVendorImage<TResult>(
  source: File,
  upload: VendorImageUploader<TResult>,
  onPrepared?: (file: Blob) => void
): Promise<TResult> {
  const policy = await apiRequest<UploadPolicy>("/public/upload-policy");
  const prepared = await prepareImageUpload(source, policy.maxImageUploadBytes);
  const file = prepared === source
    ? source
    : new File([prepared], source.name, { type: prepared.type, lastModified: source.lastModified });

  onPrepared?.(file);
  return upload(file);
}
