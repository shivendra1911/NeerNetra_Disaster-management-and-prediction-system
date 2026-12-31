"use client";

import React, { useState } from "react";
import { Language } from "@/lib/i18n";
import { HazardZone } from "@/lib/types";
import {
  AlertTriangle,
  X,
  Send,
  CheckCircle2,
  Phone,
  User,
  MapPin,
  Users,
  ShieldCheck,
} from "lucide-react";

interface WebSOSRequestModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeZone: HazardZone;
  language: Language;
  onSuccessSOS: (event: any) => void;
}

export default function WebSOSRequestModal({
  isOpen,
  onClose,
  activeZone,
  language,
  onSuccessSOS,
}: WebSOSRequestModalProps) {
  const [fullName, setFullName] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [landmark, setLandmark] = useState("");
  const [numPeople, setNumPeople] = useState("1");
  const [needType, setNeedType] = useState("TRAPPED");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [successTicket, setSuccessTicket] = useState<string | null>(null);

  const [failure,setFailure]=useState("");
  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);

    setFailure("");
    try {
      if (!navigator.geolocation) throw Error("GPS unavailable");
      const { coords }=await new Promise<GeolocationPosition>((resolve,reject)=>
        navigator.geolocation.getCurrentPosition(resolve,reject,{enableHighAccuracy:true,maximumAge:0,timeout:15000}));
      let id=localStorage.getItem("neer_web_id");
      if(!id){id="web-"+crypto.randomUUID();localStorage.setItem("neer_web_id",id);}
      const payload={
        device_uuid:id,lat:coords.latitude,lng:coords.longitude,accuracy_radius_m:coords.accuracy,
        status:"SOS",sos_type:needType+" ("+numPeople+" people) "+landmark,
        name:fullName,phone:phoneNumber,is_mesh_relayed:false,timestamp:new Date().toISOString()
      };
      const res = await fetch("/api/sos/trigger", {
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),
        signal: AbortSignal.timeout(15000)
      });
      const data=await res.json();
      if(!res.ok || data.persisted!==true || !data.message_id)throw Error("Unconfirmed");
      setSuccessTicket(data.message_id.slice(0,16));
      onSuccessSOS(data.event);
    } catch {
      setFailure(language==="hi"?"पुष्टि नहीं मिली। स्थान और नेटवर्क जाँचें। मदद के लिए दूसरे माध्यम का उपयोग करें।":"No receipt. Check location and connection. Use another way to reach help.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const resetAndClose = () => {
    setFailure("");
    setSuccessTicket(null);
    setFullName("");
    setPhoneNumber("");
    setLandmark("");
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[2500] bg-black/85 backdrop-blur-md flex items-center justify-center p-4">
      <div className="bg-[#1b2027] border border-white/15 rounded-2xl max-w-lg w-full p-5 sm:p-6 shadow-2xl space-y-4">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/10 pb-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/10 text-white border border-white/15 flex items-center justify-center">
              <AlertTriangle className="w-5 h-5 text-white animate-pulse" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-bold text-white" style={{ fontFamily: "'Space Grotesk', sans-serif" }}>
                {language === "hi"
                  ? "आपातकालीन सहायता अनुरोध (SOS)"
                  : "Emergency Assistance Request (Web SOS)"}
              </h2>
              <p className="text-xs text-white/60">
                {language === "hi"
                  ? "इस पोर्टल पर अपनी वर्तमान लोकेशन भेजें"
                  : "Share your current GPS location with this portal"}
              </p>
            </div>
          </div>

          <button
            onClick={resetAndClose}
            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/60 hover:text-white border border-white/10"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {successTicket ? (
          /* Confirmation State */
          <div className="p-5 rounded-xl bg-[#161a20] border border-white/20 text-center space-y-3">
            <CheckCircle2 className="w-12 h-12 text-white mx-auto" />
            <h3 className="text-base font-bold text-white">
              {language === "hi"
                ? "इस पोर्टल पर आपकी सूचना दर्ज हुई।"
                : "Report saved on this portal"}
            </h3>
            <p className="text-xs text-white/70 leading-relaxed">
              {language === "hi"
                ? "बचाव दल की ओर से पुष्टि नहीं मिली है।"
                : "A responder has yet to acknowledge this report. Seek help through official channels."}
            </p>

            <div className="p-3 rounded-lg bg-[#1b2027] border border-white/15 text-xs font-mono">
              <span className="text-white/60 block text-[10px]">
                {language === "hi" ? "आपातकालीन सहायता टिकट संख्या:" : "Storage receipt"}
              </span>
              <strong className="text-white text-base font-black">{successTicket}</strong>
            </div>

            <button
              onClick={resetAndClose}
              className="btn-solid-primary w-full py-2.5 rounded-full text-xs font-bold transition min-h-[40px]"
            >
              {language === "hi" ? "ठीक है, बंद करें" : "Close Confirmation"}
            </button>
          </div>
        ) : (
          /* Form State */
          <form onSubmit={handleSubmit} className="space-y-3.5">
            {/* Name */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-white/70 mb-1">
                {language === "hi" ? "आपका पूरा नाम (Full Name)" : "Your Full Name"}
              </label>
              <div className="relative">
                <User className="w-4 h-4 text-white/40 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  required
                  placeholder={language === "hi" ? "जैसे: रमेश सिंह" : "e.g. Ramesh Singh"}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full bg-[#161a20] border border-white/15 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-white/40 focus:outline-none focus:border-white/40 focus:ring-1 focus:ring-white/40"
                />
              </div>
            </div>

            {/* Phone */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-white/70 mb-1">
                {language === "hi" ? "मोबाइल नंबर (Mobile Number)" : "Contact Phone Number"}
              </label>
              <div className="relative">
                <Phone className="w-4 h-4 text-white/40 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="tel"
                  required
                  placeholder="e.g. 9876543210"
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  className="w-full bg-[#161a20] border border-white/15 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-white/40 focus:outline-none focus:border-white/40 focus:ring-1 focus:ring-white/40"
                />
              </div>
            </div>

            {/* Landmark */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-white/70 mb-1">
                {language === "hi"
                  ? "आप कहाँ फंसे हैं? (गांव / मील का पत्थर / पहचान)"
                  : "Village / Landmark / Current Location"}
              </label>
              <div className="relative">
                <MapPin className="w-4 h-4 text-white/40 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  required
                  placeholder={
                    language === "hi"
                      ? "जैसे: पुराने पुल के पास, रैणी गांव"
                      : "e.g. Near Old Bridge, Reni Village"
                  }
                  value={landmark}
                  onChange={(e) => setLandmark(e.target.value)}
                  className="w-full bg-[#161a20] border border-white/15 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-white/40 focus:outline-none focus:border-white/40 focus:ring-1 focus:ring-white/40"
                />
              </div>
            </div>

            {/* People & Need Type */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-white/70 mb-1">
                  {language === "hi" ? "कुल कितने लोग हैं?" : "Total People"}
                </label>
                <div className="relative">
                  <Users className="w-4 h-4 text-white/40 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={numPeople}
                    onChange={(e) => setNumPeople(e.target.value)}
                    className="w-full bg-[#161a20] border border-white/15 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-white/40 focus:outline-none focus:border-white/40 focus:ring-1 focus:ring-white/40 font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-white/70 mb-1">
                  {language === "hi" ? "मदद का प्रकार" : "Emergency Need"}
                </label>
                <select
                  value={needType}
                  onChange={(e) => setNeedType(e.target.value)}
                  className="w-full bg-[#161a20] border border-white/15 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-white/40 focus:ring-1 focus:ring-white/40 cursor-pointer"
                >
                  <option value="TRAPPED IN FLOOD">
                    {language === "hi" ? "पानी में फंसे हैं (Trapped)" : "Trapped in Water"}
                  </option>
                  <option value="MEDICAL EMERGENCY">
                    {language === "hi" ? "चिकित्सा सहायता (Medical)" : "Medical Emergency"}
                  </option>
                  <option value="FOOD & DRINKING WATER">
                    {language === "hi" ? "भोजन व पानी चाहिए (Food/Water)" : "Food & Drinking Water"}
                  </option>
                  <option value="ELDERLY / CHILDREN HELP">
                    {language === "hi" ? "बुजुर्ग व बच्चे फंसे हैं" : "Elderly & Children Assistance"}
                  </option>
                </select>
              </div>
            </div>

            {failure && <p role="alert" className="text-sm text-red-300">{failure}</p>}
            <button
              type="submit"
              disabled={isSubmitting}
              className="btn-solid-primary w-full py-3 rounded-full text-xs font-bold transition flex items-center justify-center gap-2 shadow-sm min-h-[44px] disabled:opacity-50 mt-2"
            >
              <Send className="w-3.5 h-3.5 text-[#161a20]" />
              <span>
                {isSubmitting
                  ? language === "hi"
                    ? "संदेश भेजा जा रहा है..."
                    : "Transmitting SOS..."
                  : language === "hi"
                  ? "पोर्टल पर सूचना भेजें"
                  : "Send SOS to this portal"}
              </span>
            </button>
          </form>
        )}
      </div>
    </div>
  );
}