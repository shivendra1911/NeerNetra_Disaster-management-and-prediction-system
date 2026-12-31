import {NextResponse} from 'next/server';
export const dynamic='force-dynamic';
export async function OPTIONS(){return new Response(null,{status:204});}
export async function GET(_req:Request){
  return NextResponse.json({error:'No verified evacuation route available',routes:[]},{status:404});
}
export const POST=GET;
