import React from 'react';

// A bad task record must not take down workbench navigation. Retrying only
// remounts the view, never a task or a pending user action.
export class TaskViewBoundary extends React.Component {
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  render(){
    if(!this.state.failed)return this.props.children;
    return <div className="wb-alert" role="alert">
      <span>{this.props.title}暂时无法显示。请重试或切换到其他页面。</span>
      <button type="button" className="wb-btn-secondary" onClick={()=>{
        this.props.reload?.();
        this.setState({failed:false});
      }}>重试</button>
    </div>;
  }
}
