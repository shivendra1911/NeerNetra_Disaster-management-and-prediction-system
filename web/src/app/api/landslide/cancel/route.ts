import { NextResponse } from 'next/server';

export async function POST() {
  return NextResponse.json({error:'Sensor reports expire automatically. This endpoint cannot create or clear alerts.'},{status:410});
}
