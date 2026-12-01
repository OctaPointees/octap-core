import { SetMetadata } from '@nestjs/common';

export const CSV_FILE_KEY = 'octap:csv-file';

/**
 * Marks a handler that answers with a CSV file, writing the response itself (`@Res()`), so the OpenAPI
 * document describes a `text/csv` download instead of a JSON body.
 */
export const CsvFile = (description: string) => SetMetadata(CSV_FILE_KEY, description);
