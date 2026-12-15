import {appendFileSync} from 'node:fs';

const app = {
  name:'Example', appHandle:'h1', running:true, bundleId:'org.example', pid:33,
  authorization:{id:'a'.repeat(64), executablePath:'/Applications/Example.app/Contents/MacOS/Example'},
};
const windows = [{windowId:'1', title:'Main', bounds:{x:0,y:0,width:500,height:300}, isOnScreen:true, onCurrentSpace:true}];
const trace = method => appendFileSync(process.env.OPENNOVA_TEST_COMPUTER_TRACE, method + '\n');
export function createComputerNative() {
  trace('created');
  return {
    available:true, isPractice:() => false,
    async connect(signal) {
      signal.throwIfAborted();
      trace('connected');
      return {
        async close() {trace('closed');},
        async request(method, params, requestSignal) {
          signal.throwIfAborted();
          requestSignal.throwIfAborted();
          trace(method);
          switch (method) {
            case 'getCapabilities': return {sessionLocked:false, permissions:{accessibility:true, screenRecording:true}};
            case 'getApp': return app;
            case 'listWindows': return windows;
            case 'getState': return {appHandle:'h1', windowId:'1', snapshotId:'s1', windows, elements:[],
              tree:process.env.OPENNOVA_TEST_COMPUTER_TREE};
            case 'screenshot':
              if (params.appHandle !== 'h1' || params.windowId !== '1') throw Error('unexpected_window');
              return {mediaType:'image/jpeg', data:Buffer.from(process.env.OPENNOVA_TEST_COMPUTER_JPEG, 'base64')};
            default: throw Error('unexpected_native_method');
          }
        },
      };
    },
  };
}
