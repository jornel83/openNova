import {validWorkbenchId as validId, validDeliveryId} from '../projects/delivery-destination.mjs';
import {projectScenes} from '../projects/scenes.mjs';
import {workflowModes} from './workbench-workflows.mjs';

export const menus={work:'工作台',staff:'员工',tasks:'任务'};
export const staffViews={roster:'员工名册',board:'团队看板',skills:'技能库',watch:'总管值守'};
export const taskViews={all:'全部任务',active:'进行中',attention:'待我处理',closed:'已关闭'};


export function workbenchRoute(hash){
  const [menu,view,id,extra,deliveryId,...rest]=hash.replace(/^#\/?/,'').split('/');
  if(menu==='staff')return {menu,view:Object.hasOwn(staffViews,view)?view:'roster'};
  if(menu==='tasks')return {menu,view:Object.hasOwn(taskViews,view)?view:'all',id:!extra&&validId(id)?id:null};
  if(menu==='work'){
    if(view==='new'){
      const scene=Object.hasOwn(projectScenes,id)?id:null;
      const mode=scene&&Object.hasOwn(workflowModes,extra)&&workflowModes[extra].scene===scene&&!workflowModes[extra].pending?extra:null;
      return {menu,view,scene,mode};
    }
    if(view==='project'&&validId(id)){
      if(extra===undefined)return {menu,view,id};
      if(extra==='delivery'&&validDeliveryId(deliveryId)&&!rest.length)return {menu,view,id,deliveryId};
    }
  }
  return {menu:'work',view:'home'};
}
