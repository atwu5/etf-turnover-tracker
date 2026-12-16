import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import MonitorPage from './monitor/MonitorPage';
import './index.css';

// 监控台独立路由（新窗口打开）；同一次挂载内路由不变，条件渲染稳定
const isMonitor = window.location.hash.startsWith('#/monitor');

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isMonitor ? <MonitorPage /> : <App />}
  </React.StrictMode>,
);
