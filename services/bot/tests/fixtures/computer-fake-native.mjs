import {appendFileSync} from 'node:fs';

const app = {
  name:'Example', appHandle:'h1', running:true, bundleId:'org.example', pid:33,
  authorization:{id:'a'.repeat(64), executablePath:'/Applications/Example.app/Contents/MacOS/Example'},
};
const windows = [{windowId:'1', appName:app.name, title:'短句练习', bounds:{x:60,y:80,width:500,height:300},
  isOnScreen:true, onCurrentSpace:true}];
const trace = method => appendFileSync(process.env.OPENNOVA_TEST_COMPUTER_TRACE, method + '\n');
export function createComputerNative() {
  trace('created');
  return {
    available:true, isPractice:() => false,
    async practice(signal) {
      signal.throwIfAborted();
      trace('open-practice');
      return '练习窗口已打开。';
    },
    async connect(signal) {
      signal.throwIfAborted();
      trace('connected');
      let snapshot = 0, value = '', preview = '';
      function state(guarded) {
        const elements = [
          {elementId:'3', guardId:guarded ? 'guard-test-3' : undefined, subrole:null,
            identifier:'example.phrase', role:'AXTextField', title:'练习短句', enabled:true,
            value, valueWritable:true, bounds:[90,155,300,32]},
          {elementId:'5', guardId:guarded ? 'guard-test-5' : undefined, subrole:null,
            identifier:'example.show', role:'AXButton', title:'本地预览', enabled:true,
            actions:['AXPress'], bounds:[405,155,115,32]},
          {elementId:'7', guardId:guarded ? 'guard-test-7' : undefined, subrole:null,
            identifier:'example.result', role:'AXStaticText', title:'预览结果', enabled:true,
            value:preview, bounds:[90,220,420,32]},
        ];
        const tree = [process.env.OPENNOVA_TEST_COMPUTER_TREE, '练习短句 '+value, '本地预览', '预览结果 '+preview].join('\n');
        return {appHandle:app.appHandle, windowId:'1', snapshotId:'s'+(++snapshot), windows, elements, tree, truncated:false};
      }
      return {
        async close() {trace('closed');},
        async request(method, params, requestSignal) {
          signal.throwIfAborted();
          requestSignal.throwIfAborted();
          trace(method);
          switch (method) {
            case 'getCapabilities': return {sessionLocked:false, permissions:{accessibility:true, screenRecording:true}};
            case 'getApp':
              if (params.selector === 'OpenNova Practice')
                throw Object.assign(Error('private native failure: '+process.env.OPENNOVA_TEST_COMPUTER_TREE), {code:'APP_UNAVAILABLE'});
              return app;
            case 'listWindows': return process.env.OPENNOVA_TEST_HIDDEN_WINDOW === '1' ? [] : windows;
            case 'getState':
              if (params.appHandle !== app.appHandle || params.windowId !== '1') throw Error('unexpected_window');
              return state(params.opennova === true);
            case 'setValue':
            case 'invoke': {
              const fill = method === 'setValue';
              if (params.appHandle !== app.appHandle || params.windowId !== '1' || params.snapshotId !== 's'+snapshot ||
                  params.elementId !== (fill ? '3' : '5') || params.guardId !== 'guard-test-'+params.elementId) throw Error('unexpected_target');
              if (fill) value = params.value;
              else preview = value;
              if (process.env.OPENNOVA_TEST_PAUSE_AFTER_WRITE === method) {
                trace('applied-' + method);
                // Simulate the process dying after a mutation but before the host has its receipt.
                await new Promise((_, reject) => requestSignal.addEventListener('abort',
                  () => reject(requestSignal.reason), {once:true}));
              }
              return {dispatched:true};
            }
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
