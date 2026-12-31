// Android owns sensing, mesh voting and gateway sync. Keep one observation per phone.
export interface LandslideAlert {
  title:string;
  message:string;
  timestamp:number;
}
