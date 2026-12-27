export const projectScenes=Object.freeze({film:'医美影像',social:'自媒体',development:'软件开发',general:'通用'});
export const supportsChatAttachments=sceneId=>sceneId==='general'||sceneId==='development';
export const supportsSelfDevelopment=sceneId=>sceneId==null||sceneId==='general'||sceneId==='development';
