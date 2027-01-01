import * as identity from './native-id.mjs';
import {createVideoSession} from './video-session.mjs';
import {startBridgeWorker} from './bridge-worker.mjs';

// MV3 requires synchronous listener registration, including on a cold wake.
startBridgeWorker(chrome,{identity,createVideoSession});
