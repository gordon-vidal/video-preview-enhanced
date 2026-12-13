import * as path from 'node:path';
import { decoderFiles, decoderNoticeFiles, LIBAV_DIR, loaderIn } from './decoder-assets';
import { ENTRY_SCRIPT, unifiedHtml } from './unified-html';

/** The project's licence and notices (THIRD_PARTY_NOTICES.md names libav.js); the decoder's own come from decoder-assets. */
export const PROJECT_NOTICES: readonly string[] = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];

/** Every repo-relative file a package of the page needs, whichever shell serves it (the VSIX, the web app). */
export interface PackageInventory {
  readonly loader: string;
  /** Each `uri()` the page document (src/unified-html.js, media/page-manifest.json) asks for. */
  readonly page: readonly string[];
  /** The workers, the decoder loader and its companions. */
  readonly decoder: readonly string[];
  readonly notices: readonly string[];
  /** All of the above, once each, sorted. */
  readonly files: readonly string[];
}

export function packageInventory(root: string): PackageInventory {
  const loader = loaderIn(path.join(root, 'media', LIBAV_DIR));
  if (!loader) throw new Error(`no libav-<version>-vpe.js in media/${LIBAV_DIR}`);
  const media = (f: string): string => `media/${f}`;
  const page = new Set<string>();
  unifiedHtml({
    cspSource: 'vpe-csp',
    base: 'vpe-base',
    loader,
    nonce: 'n',
    cfg: {},
    entryScript: ENTRY_SCRIPT,
    uri: (...p) => {
      page.add(media(p.join('/')));
      return `vpe-media/${p.join('/')}`;
    },
  });
  const decoder = decoderFiles(loader).map(media);
  const notices = [...PROJECT_NOTICES, ...decoderNoticeFiles().map(media)];
  return { loader, page: [...page], decoder, notices, files: [...new Set([...page, ...decoder, ...notices])].sort() };
}
