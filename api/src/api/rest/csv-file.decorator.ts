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
