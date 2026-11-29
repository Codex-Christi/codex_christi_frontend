// All handler requests are in-process. Chromium uses its pipe, never a listening port.
import { Socket } from 'node:net';
Socket.prototype.connect = function () {
  throw new Error('Unexpected socket connection in the offline checkout rehearsal');
};
