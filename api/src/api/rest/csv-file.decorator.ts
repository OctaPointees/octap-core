import { SetMetadata } from '@nestjs/common';

export const CSV_FILE_KEY = 'octap:csv-file';

/**
 * Marks a handler that answers with a CSV file, writing the response itself (`@Res()`), so the OpenAPI
 * document describes a `text/csv` download instead of a JSON body.
 */
export const CsvFile = (description: string) => SetMetadata(CSV_FILE_KEY, description);

export const FILE_REDIRECT_KEY = 'octap:file-redirect';

/**
 * Marks a handler that answers with a 302 to a short-lived file URL (`@Res()`), so the OpenAPI document
 * describes the redirect instead of a JSON body.
 */
export const FileRedirect = (description: string) => SetMetadata(FILE_REDIRECT_KEY, description);

export const IMAGE_FILE_KEY = 'octap:image-file';

/**
 * Marks a handler that answers with an image it writes itself (`@Res()`), so the OpenAPI document
 * describes a JPEG, PNG or WebP download instead of a JSON body.
 */
export const ImageFile = (description: string) => SetMetadata(IMAGE_FILE_KEY, description);

export const DOCUMENT_FILE_KEY = 'octap:document-file';

/**
 * Marks a handler that answers with a document it writes itself (`@Res()`): a PDF or a photo, so the
 * OpenAPI document describes that download instead of a JSON body.
 */
export const DocumentFile = (description: string) => SetMetadata(DOCUMENT_FILE_KEY, description);

export const MULTIPART_KEY = 'octap:multipart';

/** One field of a `multipart/form-data` body: a file (`binary`), several, or text. */
export interface MultipartField {
  name: string;
  kind: 'file' | 'files' | 'text';
  required: boolean;
  description: string;
}

/**
 * Marks a handler whose body is `multipart/form-data` (photos), so the OpenAPI document describes
 * its fields instead of a JSON body.
 */
export const Multipart = (fields: MultipartField[]) => SetMetadata(MULTIPART_KEY, fields);
