import type { Response } from 'express';

/**
 * Sends a file Waymark keeps itself, by the full path its own code looked up. Express takes any folder on that path
 * whose name starts with a dot for a hidden one and answers 404, and Waymark's own folder is `~/.waymark` (#228).
 * The caller has checked the name; nothing from a request reaches the path here.
 */
export function sendStoredFile(res: Response, path: string, missing = 'not found'): void {
  res.sendFile(path, { dotfiles: 'allow' }, error => {
    if (error && !res.headersSent) res.removeHeader('Cache-Control'), res.status(404).json({ error: missing });
  });
}
