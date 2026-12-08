import * as childProcess from 'node:child_process';
import { createThumbHost } from './thumb-decode';

// spawn is read once, when this module loads: tests swap child_process.spawn around require() of it.
export const { decodeThumb, thumbArgs, fitBox, nativeThumb } = createThumbHost(childProcess.spawn);
