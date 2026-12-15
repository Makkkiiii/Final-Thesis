export const MAX_RECORDS=100;
export const state={records:[],malformedCount:0,port:null,reader:null,keepReading:false,buffer:"",demoTimer:null,demoTrial:0,charts:{decision:null,latency:null,distance:null}};
export function addRecord(record){state.records.push(record);if(state.records.length>MAX_RECORDS)state.records.splice(0,state.records.length-MAX_RECORDS)}
export function clearRecords(){state.records.length=0;state.malformedCount=0}
