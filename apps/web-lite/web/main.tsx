import {createRoot} from 'react-dom/client';
import {createWorkbenchReactRenderer} from '../../desktop/src/legacy/react-workbench';
import WebLiteApp from './WebLiteApp';
import {installWorkbenchBridge} from './web-bridge';

// iframe 启动时立即调用宿主，需要先登记桥接和共享渲染器。
const host = window as Window & {
  installWorkbenchBridge?: typeof installWorkbenchBridge;
  createWorkbenchReactRenderer?: typeof createWorkbenchReactRenderer;
};
host.installWorkbenchBridge = installWorkbenchBridge;
host.createWorkbenchReactRenderer = createWorkbenchReactRenderer;
createRoot(document.getElementById('root')!).render(<WebLiteApp/>);
