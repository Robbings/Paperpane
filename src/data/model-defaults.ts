import type { SettingsView } from '@/ui/settings/types';
export const emptySettings:SettingsView={revision:'empty',endpoints:[],models:[],defaultModelId:null,features:[],prompts:[],runtime:{timeoutSec:120,concurrency:3,maxOutputTokens:null},sync:{enabled:false,webdavUrl:'',username:'',hasPassword:false,uploadPdfs:true}};
