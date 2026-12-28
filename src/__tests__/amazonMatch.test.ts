import { describe, it, expect } from 'vitest';
import { judge, ListingIndex, parseReport } from '../modules/amazon/match';

const v = (model: string, brand: string, name: string, sku = '', ean?: [string, string]) => judge({ model, brand, ean: ean?.[0] }, { name, sku, ean: ean?.[1] }).verdict;
const NEO = 'Motorola Edge 70 Neo 5G (Pantone Milky Blue, 8GB RAM, 128GB Storage) | 6.8-inch 144Hz | 45W TurboPower Charger | Android 16';

describe('same product or not', () => {
  it('matches how the shop names its SKUs', () => {
    expect(v('Moto Edge 70 Neo 8/128GB (Pantone Milky Blue)', 'Motorola', NEO, 'Moto Edge 70 Neo 8/128GB (Milky Blue)')).toBe('same');
    expect(v('OPPO Reno 16C 5G 8/256GB (Violet)', 'OPPO', 'OPPO Reno 16 C 5G 8GB+256GB Twilight Violet', 'OPPO Reno 16C 5G 8/256GB (Violet)')).toBe('same');
    expect(v('Jbl Tune 310C USB-C Wired Headphone (Black) (JBLT310CBLK)', 'JBL', 'JBL Tune 310 Wired in Ear Type C Headphones (Black)', 'JBL Tune 310 Wired (Black)', ['1200130011146', '1200130011146'])).not.toBe('no');
  });
  it('another model, memory or colour is refused', () => {
    expect(v('Moto Edge 70 8/128GB (Milky Blue)', 'Motorola', NEO)).toBe('no');
    expect(v('Moto Edge 70 Pro 8/128GB (Milky Blue)', 'Motorola', NEO)).toBe('no');
    expect(v('Moto Edge 70 Neo 8/256GB (Milky Blue)', 'Motorola', NEO)).toBe('no');
    expect(v('Moto Edge 70 Neo 8/128GB (Red)', 'Motorola', NEO)).toBe('no');
    expect(v('Samsung A26 5G 8/128GB (White)', 'Samsung', 'Samsung Galaxy A56 5G (Awesome White, 8GB, 128GB)')).toBe('no');
  });
  it('a barcode on the wrong Amazon page is only a "maybe", with the reason', () => {
    const r = judge({ model: 'Infinix Magpad Wireless Magnetic Charger (Gray)', brand: 'Infinix', ean: '4894947017148' }, { name: 'Infinix Note 40 5G (Titan Gold, 256 GB) (8 GB RAM)', ean: '4894947017148' });
    expect(r.verdict).toBe('maybe'); expect(r.problem).toBeTruthy();
  });
  it('leading zeros in a barcode do not matter', () => {
    expect(judge({ model: 'Moto Edge 70 Neo 8/128GB (Milky Blue)', brand: 'Motorola', ean: '840493632889' }, { name: NEO, ean: '0840493632889' }).byBarcode).toBe(true);
  });
  it('colour not named by Amazon → maybe', () => {
    expect(v('Moto Edge 70 Neo 8/128GB (Blue)', 'Motorola', 'Motorola Edge 70 Neo 5G (8GB RAM, 128GB Storage)')).toBe('maybe');
  });
});

/** Wrong matches seen in the shop's own data on 28 Dec 2026, and right ones that must stay. */
describe('cases from the real account', () => {
  const wrong: [string, string, string, string][] = [
    ['JBL Partybox Wireless Mic (JBLPBWIRLESSMIC)', 'JBL', 'JBL Partybox 310 | Portable Bluetooth Party Speaker | 240W Monstrous Pro Sound', 'JBL Party Box 310 (Black)'],
    ['JBl Tune Buds True Wireless In-Ear Noise Cancelling Earbuds (Black) (JBLTBUDSBLK)', 'JBL', 'JBL Tune 165BT by Harman Wireless in Ear Neckband Headphone with Mic (Black)', 'JBL 165BT Wireless Headphone (Black)'],
    ['JBl Tune Buds True Wireless In-Ear Noise Cancelling Earbuds (Blue)', 'JBL', 'JBL Tune 700BT by Harman, 27-Hours Playtime with Quick Charging, Wireless Over Ear Headphones (Blue)', 'JBL Tune 700BT Headphones (Blue)'],
    ['Nothing CMF Buds 2 (Dark Grey)', 'Nothing', 'Nothing Phone (2) (Dark Grey, 12GB RAM + 256GB)', 'Nothing Phone 2 5G 12/256GB (Grey)'],
    ['Realme 100W Soundbar (Black)', 'Realme', 'Realme 11 Pro+ 5G (Astral Black, 12GB RAM, 256GB Storage) | 120 Hz Curved Display | 100W Charging', 'Realme 11 Pro+ 5G 12/256GB (Black)'],
    ['Realme Buds Air (Black)', 'Realme', 'realme Buds Air 2 True Wireless in Ear Earbuds with Mic, Active Noise Cancellation (Closer Black)', 'Realme Buds Air 2 (Black)'],
    ['Realme Buds Air 2 (Closer Gold)', 'Realme', 'realme Buds Air 2 Bluetooth Truly Wireless in Ear Earbuds with mic, ANC (Closer White)', 'Realme Buds Air 2 (White)'],
    ['Realme Watch 2 (Black)', 'Realme', 'realme Band 2 Space Grey', 'Realme Band 2 (Grey)'],
    ['Realme Pad X 4/64GB (Glacier Blue) (Wifi Only)', 'Realme', 'realme Pad X WiFi Tablet | 4GB RAM 64GB ROM (Expandable), 27.9cm (11 inch) (Glowing Grey)', 'Realme Pad X 4/64GB (Grey) Wifi Only'],
    ['Samsung A07 5G 4/128GB (Light Violet)', 'Samsung', 'Samsung Galaxy A07 5G (Light Green, 4GB RAM, 128GB Storage)_Other Offers', 'Samsung A07 5G 4/128GB (Green)'],
    ['Samsung A37 5G 8/256GB (Awesome Lavender)', 'Samsung', 'Samsung Galaxy A37 5G (Awesome Charcoal, 8GB RAM, 256GB Storage), Agentic AI', 'Samsung A37 8/256GB (Charcoal)'],
    ['Samsung S23 FE Silicone Case (Graphite)', 'Samsung', 'Samsung Galaxy S23 FE Silicone Case, Mint and Gray', 'Samsung S23 FE Silicone Case (Mint/Gray)'],
    ['Samsung Watch 4 Classic Bluetooth (Black)', 'Samsung', 'Samsung Galaxy Watch4 Classic LTE (4.6cm, Black, Compatible with Android only)', 'Samsung Watch 4 Classic LTE (Black)'],
    ['Pebble Prism Ultra Smart Watch (PFB20 Green)', 'Pebble', 'Pebble Prism Ultra 1.69" HD Display with Bluetooth Calling Smartwatch Gold', 'Pebble Prism Ultra (PFB20 Gold)'],
    ['Moto G06 Power 4/64GB (Pantone Laurel Oak)', 'Motorola', 'Moto g06 Power (Pantone Tendril, 64 GB) (4 GB RAM)', 'Moto G06 Power 4/64GB (Pantone Tendril)'],
    ['Moto G37 5G 4/64GB (Pantone Capri Cyan)', 'Motorola', 'Motorola Moto g37 5G (Pantone Nautical Blue, 64GB Storage, 4GB RAM) | 5G Smartphone', 'Moto G37 4/64GB (Blue)'],
    ['Moto G96 5G 8/256GB (Pantone Cattleya Orchid)', 'Motorola', 'Moto G96 5G AI Smartphone (Ashleigh Blue, 8GB RAM+ 256GB Storage) | Snapdragon', 'Moto G96 5G 8/256Gb (Blue)'],
    ['Sony Wireless Stereo Headset Earbuds (White) (WF-C500)', 'Sony', 'Sony Mdr-Zx110Ap Wired On Ear Stereo Headphones With Mic (White)', 'Sony MDR-ZX110AP Wired Headphones(White)'],
    ['Redmi Buds 6 (Ivy Green)', 'Xiaomi', 'Xiaomi 11i 5G (Camo Green, 6GB RAM, 128GB Storage),Medium', 'Xiaomi 11i 5G 6/128GB (Green)'],
    ['Redmi Earbuds S (Black)', 'Xiaomi', 'Redmi Note 13 Pro+ (Fusion Black, 8GB RAM, 256GB Storage) | World\'s First', 'Redmi Note 13 Pro+ Black, 8GB 256GB'],
    ['Samsung S25 Ultra 12/256GB (Titanium Silverblue)', 'Samsung', 'Samsung Galaxy S25 Ultra 5G AI Smartphone (Titanium Gray, 12GB RAM, 256GB Storage)', 'Samsung S25 Ultra 5G 12/256GB (Gray)'],
    ['Samsung S23 FE Silicone Case (White / Gray) (EF-PS711TWEGIN)', 'Samsung', 'Samsung Galaxy S23 FE Silicone Case, Mint and Gray', 'Samsung S23 FE Silicone Case (Mint/Gray)'],
    ['JBL Encore 2 Party Box', 'JBL', 'JBL Partybox Encore Essential2 Wireless Bluetooth Party Speaker, AI Sound Boost', 'JBL Encore Essential 2 Party Box (Black)'],
    ['Samsung S23 FE Silicone Case (White / Gray) (EF-PS711TWEGIN)', 'Samsung', 'Samsung Galaxy S23 FE Silicone Case, Graphite', 'Samsung S23 FE Silicone Case (Graphite)'],
    ['JBL GO4 Portable Bluetooth Speaker (Sand)', 'JBL', 'JBL Go 4, Wireless Ultra Portable Bluetooth Speaker, Pro Sound, Vibrant Colors, Water & Dust Proof, Type C (Without Mic, Blue)', ''],
    ['JBL GO4 Portable Bluetooth Speaker (Sand)', 'JBL', 'ZORBES Silicone Cover for JBL GO4 Bluetooth Speaker Precision Fit Skin', ''],
    ['JBL GO4 Portable Bluetooth Speaker (Sand)', 'JBL', 'ZORBES Compatible with JBL GO4, Bluetooth Speaker Silicone Cover, Precision-fit, Anti-Slip Skin Cover', ''],
    ['HMD Vibe 2 5G 6/128GB (Nordic Blue)', 'HMD', 'HMD Vibe 5G (Nordic Blue, 6GB RAM, 128GB Storage)', ''],
  ];
  it.each(wrong)('never sure about %s', (model, brand, name, sku) => expect(v(model, brand, name, sku)).not.toBe('same'));
  const right: [string, string, string, string][] = [
    ['JBL Bar 500 Pro 5.1 Soundbar With Wireless Subwoofer (Black)', 'JBL', 'JBL Bar 500 Pro Dolby Atmos® Soundbar with Wireless Subwoofer, 5.1 Channel', 'JBL Bar 500 Pro 5.1 Soundbar (Black)'],
    ['JBL EasySing Wireless Dual Mic', 'JBL', 'JBL EasySing Mics, Two Wireless Microphones with AI Vocal Removal (Black) | AI-Powered', 'JBL EasySing Dual Mic (Black)'],
    ['JBL Live Beam 3 True Wireless Earbuds (Black)', 'JBL', 'JBL Live Beam 3 TWS,Hi-Res Audio True ANC Earbuds,Smart Case with Touch Display (Black)', 'JBL New Live Beam 3 Headphones (Black)'],
    ['JBL Partybox 110 Portable Party Speaker 160W (Black)', 'JBL', 'JBL Partybox 110, BITA Award Winner- Best Party Speaker, 160W, Deep Bass', 'JBL PartyBox 110 160 Watt (Black)'],
    ['JBL Tour One M2 Wireless Over Ear Noise Cancelling Headphones (Black)', 'JBL', 'JBL Tour One M2 Adaptive Noise Cancelling Bluetooth Over Ear Headphones,Spatial (Black)', 'JBL Tour One M2 Headphone (Black)'],
    ['Moto Edge 70 Fusion 12/256GB (Pantone Blue Surf )', 'Motorola', 'Motorola Edge 70 Fusion 5G (Pantone Blue Surf, 12GB RAM, 256GB Storage) | AI', 'Moto Edge 70 Fusion 12/256 (BlueSurf)'],
    ['Moto G37 Power 5G 4/128GB (Pantone Impenetrable Black)', 'Motorola', 'Motorola Moto g37 Power 5G (Pantone Impenetrable, 128GB Storage, 4GB RAM) | 7000mAh', 'Moto G37 Power 5G 4/128GB (Impenetrable)'],
    ['Moto G67 Power 5G 8/128GB (Pantone Curacao Blue)', 'Motorola', 'Motorola G67 Power (Pantone Blue Curacao, 8GB RAM, 128GB Storage)', 'Moto G67 Power 5G 8/128GB (Blue)'],
    ['Moto Pad 60 Neo 8/128GB (Pantone Bronze Green)', 'Motorola', 'Moto Pad 60 Neo 5G (Pantone Bronze Green, 128, GB, 8, GB)', 'Moto Pad 60 Neo 5G 8/128GB (Green)'],
    ['Nothing Phone 4A 8/256GB (Black)', 'Nothing', 'Nothing Phone (4a) 5G (Black, 8GB RAM, 256GB Storage) | Snapdragon 7s Gen 4', 'Nothing Phone 4a Black, 8/256'],
    ['OnePlus Smart TV Y Series Y1 32 Inch', 'OnePlus', 'OnePlus 80 cm (32 inches) Y Series HD Ready LED Smart Android TV 32Y1 (Black)', 'OnePlus Smart TV Y Series Y1 32 Inch'],
    ['Pebble Calling Smart Watch Mettle (Gold) (PFB50)', 'Pebble', 'Pebble Mettle 1.32" Round HD Display, BT Calling, Voice Assistance', 'Pebble Mettle (Gold) (PFB50)'],
    ['Realme Buds Air 2 (Black)', 'Realme', 'realme Buds Air 2 True Wireless in Ear Earbuds with Mic, Active Noise Cancellation (Closer Black)', 'Realme Buds Air 2 (Black)'],
    ['Realme Buds Air 3 (Starry Blue)', 'Realme', 'realme Buds Air 3 True Wireless in-Ear Earbuds with 42dB Active Noise Cancellation (Starry Blue)', 'Realme Buds Air 3 (Blue)'],
    ['Realme TechLife Watch S100 (Black)', 'Realme', 'realme TechLife Watch S100 1.69 HD Display with Temperature Sensor Smartwatch (Black Strap, Free Size)', 'Realme Tech Life Watch S100 (Black)'],
    ['Samsung A17 5G 6/128GB (Light Blue)', 'Samsung', 'Samsung Galaxy A17 5G (Blue, 6GB RAM, 128GB Storage) | 50 MP No Shake Camera', 'Samsung A17 5G 6/128GB (Blue)'],
    ['Samsung F17 5G 6/128GB (Violet Pop)', 'Samsung', 'Samsung Galaxy F17 5G (Violet Pop, 128 GB) (6 GB RAM)', 'Samsung F17 5G 6/128GB (Violet)'],
    ['Samsung Book3 Pro 360 Laptop i5 16/512GB (Graphite) (NP960QFG-KA2IN)', 'Samsung', 'Samsung Galaxy Book3 Pro 360 Intel 13th Gen i5 EvoTM 40.62cm(16") Touchscreen Laptop (16 GB/512 GB SSD, Graphite)', 'Samsung Book3 Pro 360 16/512 (Graphite)'],
    ['Redmi Earbuds 2C (Black)', 'Xiaomi', 'Redmi Earbuds 2C Truly Wireless in Ear Earbuds with Mic, Bluetooth 5.0, Upto 12hrs (Black)', 'Redmi Earbuds 2C (Black)'],
    ['Redmi Power Bank 20000 18W (Black)', 'Xiaomi', 'Redmi 20000mAh Li-Polymer Power Bank, USB Type-C Inputand Micro USB Ports, 18W Fast Charging (Black)', 'Redmi Power Bank 20000 18w (Black)'],
    ['Vivo V40 Pro 8/256GB (Titanium Grey)', 'Vivo', 'Vivo V40 Pro 5G AI Smartphone (Titanium Grey, 8GB RAM+ 256GB Storage)', 'Vivo V40 Pro 5G 8/256GB (Grey)'],
    ['Samsung S23 FE Silicone Case (Mint / Gray)', 'Samsung', 'Samsung Galaxy S23 FE Silicone Case, Mint and Gray', 'Samsung S23 FE Silicone Case (Mint/Gray)'],
    ['Marshall Emberton 2 Bluetooth Speaker (Black/Brass)', 'Marshall', 'Marshall Emberton II Portable Bluetooth Speaker (Black & Brass)', 'Marshall Emberton 2 (Black & Brass)'],
    ['Mi Super Bass Wireless Headphones (Black and Red)', 'Xiaomi', 'MI Super Bass Bluetooth Wireless On Ear Headphones with Mic (Black and Red)', 'Mi Super Bass Headphones (Black-Red)'],
    ['JBL GO4 Portable Bluetooth Speaker (Sand)', 'JBL', 'JBL Go 4, Wireless Ultra Portable Bluetooth Speaker, Pro Sound, Vibrant Colors, Water & Dust Proof, Type C (Without Mic, Sand)', ''],
    ['HMD Vibe 2 5G 6/128GB (Nordic Blue)', 'HMD', 'HMD Vibe2 5G (Nordic Blue, 6GB RAM, 128GB Storage)', ''],
  ];
  it.each(right)('still finds %s', (model, brand, name, sku) => { const r = judge({ model, brand }, { name, sku }); expect([r.verdict, r.problem]).toEqual(['same', null]); });
});

describe('finding listings quickly', () => {
  it('700 products against 3,000 listings', () => {
    const list = Array.from({ length: 3000 }, (_, i) => ({ sku: `Moto G${i % 90} Power ${4 + (i % 3) * 4}/${128 * (1 + (i % 2))}GB (${['Black', 'Blue', 'Green'][i % 3]})`, name: `Motorola Moto G${i % 90} Power 5G`, asin: `B0${i}` }));
    const t = Date.now(); const ix = new ListingIndex(list);
    let n = 0; for (let i = 0; i < 700; i++) n += ix.find({ model: `Moto G${i % 90} Power 4/128GB (Black)`, brand: 'Motorola' }).length;
    expect(n).toBeGreaterThan(0); expect(Date.now() - t).toBeLessThan(6000);
  });
});

describe('listings report', () => {
  const H = 'item-name\titem-description\tlisting-id\tseller-sku\tprice\tquantity\topen-date\tproduct-id-type\tasin1\tproduct-id\tfulfilment-channel\tstatus';
  it('reads SKUs, ASINs, EANs, FBA and status', () => {
    const r = parseReport(`\uFEFF${H}\r\n${NEO}\tx\t1\tMoto Edge 70 Neo 8/128GB (Milky Blue)\t36499\t\t26/12/2026\t4\tB0HTVNCWYD\t0840493632889\tAMAZON_IN\tActive\r\nOther\t\t2\tS2\t1,299.00\t4\t\t1\tB0AAAAAAAA\tB0AAAAAAAA\tDEFAULT\tInactive\r\n`);
    expect(r.full).toBe(true);
    expect(r.rows[0]).toEqual({ sku: 'Moto Edge 70 Neo 8/128GB (Milky Blue)', name: NEO, asin: 'B0HTVNCWYD', ean: '0840493632889', price: 36499, quantity: null, channel: 'fba', status: 'Active' });
    expect(r.rows[1]).toMatchObject({ price: 1299, quantity: 4, channel: 'merchant', ean: null });
  });
  it('refuses another file', () => { expect(() => parseReport('a\tb\n1\t2')).toThrow(/not a listings report/); });
});

describe('the page has our EAN', () => {
  const v = (model: string, brand: string, name: string, category?: string) => judge({ model, brand, ean: '8901234567890', category }, { name, ean: '8901234567890' });
  it.each([
    ['5 Elements VIBE II Bluetooth Neckband (Blue) R30', '5 Elements', '5E Vibe II Water-Resistant Wireless Bluetooth Neckband (Blue)'],
    ['Apple AirPods Pro 2nd Generation (White) MQD83HN/A', 'Apple', 'Apple AirPods Pro (2nd Generation)'],
    ['Boat Energyshroom PB400 20000mAh Powerbank (Steel Blue)', 'Boat', 'Energyshroom PB400(Steel Blue)'],
    ['JBL Party Box 330 Speaker', 'JBL', 'JBL Partybox 330, Portable Bluetooth 280W Party Speaker, AI Sound Boost, Futuristic Light Show'],
    ['JBL GO5 Bluetooth Speaker (Orange)', 'JBL', 'JBL Go 5 Portable Bluetooth Speaker with Pro Sound & Deep Bass, Ambient Edge Lighting, Upto 10 Hours (Orange)'],
    ['JBL Quantum 100 M2 Wired Over-Ear Headsets (Black)', 'JBL', 'JBL Quantum 100M2 Wired Gaming Headphones, Supports Windows sonic spatial audio, 40mm Real'],
    ['Marshall Emberton III Bluetooth Speaker (Sage)', 'Marshall', 'Marshall Smartchoice Emberton III Compact Portable Bluetooth Speaker with 32+ Hours of Playtime (Sage)'],
    ['Marshall Motif 2 A.N.C Ture Wireless Headphones ( Black)', 'Marshall', 'Marshall Motif II ANC - True Wireless Active Noise Cancelling Bluetooth Headphones, Earbuds'],
    ['Moto Turbo Power 68W Charger (Black)', 'Motorola', 'Motorola TurboPower 68W Type-C Wall Charger, Model MC-684N, Black'],
    ['Noise Airwave Max 5 Headphone (Corbon Black)', 'Noise', 'Noise Airwave Max 5 Wireless Over-Ear Headphones with Adaptive Hybrid ANC (up to 50dB)'],
    ['OnePlus TV 43 Y1', 'OnePlus', 'OnePlus 108 cm (43 inches) Y Series Full HD LED Smart Android TV 43Y1 (Black)'],
    ['Pebble TRUBUDS True Wireless Earbods (Peach)', 'Pebble', 'Pebble Trubuds Ultra Low Latency, Environmental Noise Cancelling, Build in Mic, Deep Bass'],
    ['Portronics Toad 30 Wireless Mouse (Black)', 'Portronics', 'Portronics Toad 30 Wireless Mouse with 2.4 GHz Connectivity, USB Receiver, 6 Buttons'],
    ['Portronics Sound Drum 10W (Black) (POR 871)', 'Portronics', 'Portronics SoundDrum 10W Portable Bluetooth Stereo Speaker with Powerful Bass, Aux 3.5 mm'],
    ['Redmi A7 3/64GB (Sky Blue)', 'Redmi', 'REDMI A7 4G (Sky Blue, 3 GB RAM, 64GB Storage) | Large 17.48cm (6.88) Smooth 120Hz Display | 15W charger'],
    ['Samsung 25W Power Adapter (White) (EP-T2510NWNGIN)', 'Samsung', 'Samsung Original 25W USB Type-C Travel Adaptor Without Cable for Google Pixel, Xiaomi (White)'],
    ['Samsung Z Fold7 Silicone Case Cover (Gray)', 'Samsung', 'Samsung Galaxy Fold7 Silicone Case, Gray'],
    ['Samsung Z Flip6 Anti-reflecting Film Cover', 'Samsung', 'Samsung Galaxy Z Flip6 Anti-Reflection Film, Transparency Transparent'],
    ['Sony Wireless Stereo Headset (Blue) WF-XB700', 'Sony', 'Sony WF-XB700 Bluetooth Truly Wireless in Ear Earbuds with Mic Extra Bass with 18 Hours Battery'],
    ['Sony Wireless Noise Canceling Stereo Headset Headphone (Black) WH-1000XM6', 'Sony', 'Sony WH-1000XM6 Flagship Noise Cancelling Over-Ear Wireless Bluetooth Headphones, Signature'],
    ['Skullcandy Crusher ANC 2 (True Black) S6CAW', 'Skullcandy', 'Skullcandy Crusher ANC 2 Wireless Bluetooth Over-Ear Headphones with Active Noise Cancellation'],
    ['Ai+ Nova 2 Ultra 5G 8/128GB (Without Buds) (Blue)', 'Ai+', 'AI+ Nova 2 Ultra 5G (Blue, 128 GB) (8 GB RAM)'],
    ['HMD Vibe 2 5G 6/128GB (Nordic Blue)', 'HMD', 'HMD Vibe 5G Smartphone (Nordic Blue, 6GB RAM, 128GB Storage)'],
  ])('%s is the same product', (m, b, n) => expect([v(m, b, n).verdict, v(m, b, n).problem]).toEqual(['same', null]));
  it.each([
    ['Infinix Magpad Wireless Magnetic Charger (Gray)', 'Infinix', 'Infinix Note 40 5G (Titan Gold, 256 GB) (8 GB RAM)'],
    ['Amazon Echo Show 5 2nd Gen Alexa (Blue)', 'Amazon', 'Staging Product Not for Retail Sale'],
    ['Boat Rockerz 109 Wireless Earphones (Black)', 'Boat', 'boAt Rockerz 110 Wireless Neckband with Up to 40 hrs Playtime, Dual Device Pairing'],
    ['Moto Edge 70 Pro Plus 12/256GB (Pantone Zinfandel Maroon)', 'Motorola', 'Motorola Edge 70 Pro 5G (Marble - Pantone Lily White, 12GB RAM, 256GB Storage) | MediaTek'],
    ['Boat Wave Pro (Deep Blue)', 'Boat', 'boAt Wave Pro47 Made in India Smartwatch w/ 1.69" (4.2 cm) HD Display, Fast Charging'],
    ['Realme 30W Dart Charge Power Bank (Black) (10000mAH)', 'Realme', 'realme Lithium Polymer 10000 mAh Power Bank Fast Charging, 30 W (Yellow)'],
    ['Portronics Car Power One 150W Car Power Inverter (Black) (POR 003)', 'Portronics', 'Portronics 200W Car Power One with 30W Type-C PD,12V Car Plug Power Cord'],
    ['Samsung Tab S10 FE Back Cover Keyboard', 'Samsung', 'Samsung Galaxy Tab S9 Book Cover Keyboard, Black'],
    ['Portronics Crisp & Clear Sound in-Ear Earphone (Light Blue) (POR 1492)', 'Portronics', 'Portronics Conch 50 in-Ear Wired Earphone with Mic, 3.5mm Audio Jack(Light Blue)'],
    ['Moto G67 Power 5G 8/256GB (Pantone Parachute)', 'Motorola', 'Motorola G67 Power 5G (Pantone Parachute, 8GB RAM, 128GB Storage)'],
  ])('%s is shown to be checked', (m, b, n) => expect(v(m, b, n).verdict).toBe('maybe'));
  it('a cover from another maker is not our product', () => expect(judge({ model: 'Fire Boltt Ninja Pro Max Smart Watch (Black)', brand: 'Fire Boltt' }, { name: 'Smart Watch Belt 22mm Compatible With Fire-Boltt Ninja Pro Max (Black)', brand: 'Colorcase' }).verdict).toBe('no'));
});
