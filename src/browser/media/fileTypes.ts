import { extname } from 'node:path';

/** File types by extension, for matching a file against an input's `accept`. Unlisted types count as unknown, not as refused. */
const TYPES: Record<string, string[]> = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg', 'jfif'], 'image/gif': ['gif'], 'image/webp': ['webp'], 'image/bmp': ['bmp'], 'image/svg+xml': ['svg'], 'image/avif': ['avif'],
  'image/heic': ['heic'], 'image/heif': ['heif'], 'image/tiff': ['tif', 'tiff'], 'image/x-icon': ['ico'],
  'video/mp4': ['mp4', 'm4v'], 'video/quicktime': ['mov'], 'video/webm': ['webm'], 'video/x-matroska': ['mkv'], 'video/x-msvideo': ['avi'], 'video/x-flv': ['flv'], 'video/x-ms-wmv': ['wmv'], 'video/mpeg': ['mpg', 'mpeg'], 'video/3gpp': ['3gp'],
  'audio/mpeg': ['mp3'], 'audio/wav': ['wav'], 'audio/mp4': ['m4a'], 'audio/aac': ['aac'], 'audio/flac': ['flac'], 'audio/ogg': ['ogg', 'oga', 'opus'],
  'text/plain': ['txt', 'log'], 'text/csv': ['csv'], 'text/html': ['html', 'htm'], 'text/markdown': ['md'], 'text/vtt': ['vtt'], 'application/x-subrip': ['srt'],
  'application/json': ['json'], 'application/xml': ['xml'], 'application/pdf': ['pdf'], 'application/zip': ['zip'], 'application/x-7z-compressed': ['7z'], 'application/vnd.rar': ['rar'], 'application/gzip': ['gz', 'tgz'],
  'application/msword': ['doc'], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.ms-excel': ['xls'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.ms-powerpoint': ['ppt'], 'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx']
};
const TYPE_OF = new Map<string, string>(Object.entries(TYPES).flatMap(([type, extensions]) => extensions.map(extension => [`.${extension}`, type] as const)));

/** How well an input with this `accept` suits the files: 2 it names their type, 1 it does not say, 0 it asks for something else. */
export function acceptScore(accept: string, files: string[]): 0 | 1 | 2 {
  const tokens = accept.toLowerCase().split(',').map(token => token.trim()).filter(Boolean);
  if (!files.length || !tokens.length || tokens.some(token => token === '*' || token === '*/*')) return 1;
  const scores = files.map(file => {
    const name = file.toLowerCase(), type = TYPE_OF.get(extname(name));
    if (tokens.some(token => token.startsWith('.') ? name.endsWith(token) : token.endsWith('/*') ? type?.startsWith(token.slice(0, -1)) : token.replace(/^image\/jpg$/, 'image/jpeg') === type)) return 2;
    return !type && tokens.some(token => token.includes('/')) ? 1 : 0;
  });
  return Math.min(...scores) as 0 | 1 | 2;
}
