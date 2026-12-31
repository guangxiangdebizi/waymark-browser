/** Every time zone of Windows by the name it has in the registry (tzutil /l, Windows 11 24H2). */
const WINDOWS_ZONES = (
  'AUS Central Standard Time|AUS Eastern Standard Time|Afghanistan Standard Time|Alaskan Standard Time|Alberta Standard Time|Aleutian Standard Time|'
  + 'Altai Standard Time|Arab Standard Time|Arabian Standard Time|Arabic Standard Time|Argentina Standard Time|Astrakhan Standard Time|'
  + 'Atlantic Standard Time|Aus Central W. Standard Time|Azerbaijan Standard Time|Azores Standard Time|Bahia Standard Time|Bangladesh Standard Time|'
  + 'Belarus Standard Time|Bougainville Standard Time|British Columbia Standard Time|Canada Central Standard Time|Cape Verde Standard Time|'
  + 'Caucasus Standard Time|Cen. Australia Standard Time|Central America Standard Time|Central Asia Standard Time|Central Brazilian Standard Time|'
  + 'Central Europe Standard Time|Central European Standard Time|Central Pacific Standard Time|Central Standard Time|Central Standard Time (Mexico)|'
  + 'Chatham Islands Standard Time|China Standard Time|Cuba Standard Time|Dateline Standard Time|E. Africa Standard Time|E. Australia Standard Time|'
  + 'E. Europe Standard Time|E. South America Standard Time|Easter Island Standard Time|Eastern Standard Time|Eastern Standard Time (Mexico)|'
  + 'Egypt Standard Time|Ekaterinburg Standard Time|FLE Standard Time|Fiji Standard Time|GMT Standard Time|GTB Standard Time|Georgian Standard Time|'
  + 'Greenland Standard Time|Greenwich Standard Time|Haiti Standard Time|Hawaiian Standard Time|India Standard Time|Iran Standard Time|'
  + 'Israel Standard Time|Jordan Standard Time|Kaliningrad Standard Time|Korea Standard Time|Libya Standard Time|Line Islands Standard Time|'
  + 'Lord Howe Standard Time|Magadan Standard Time|Magallanes Standard Time|Manitoba Standard Time|Marquesas Standard Time|Mauritius Standard Time|'
  + 'Middle East Standard Time|Montevideo Standard Time|Morocco Standard Time|Mountain Standard Time|Mountain Standard Time (Mexico)|Myanmar Standard Time|'
  + 'N. Central Asia Standard Time|Namibia Standard Time|Nepal Standard Time|New Zealand Standard Time|Newfoundland Standard Time|Norfolk Standard Time|'
  + 'North Asia East Standard Time|North Asia Standard Time|North Korea Standard Time|Omsk Standard Time|Pacific SA Standard Time|Pacific Standard Time|'
  + 'Pacific Standard Time (Mexico)|Pakistan Standard Time|Paraguay Standard Time|Qyzylorda Standard Time|Romance Standard Time|Russia Time Zone 10|'
  + 'Russia Time Zone 11|Russia Time Zone 3|Russian Standard Time|SA Eastern Standard Time|SA Pacific Standard Time|SA Western Standard Time|'
  + 'SE Asia Standard Time|Saint Pierre Standard Time|Sakhalin Standard Time|Samoa Standard Time|Sao Tome Standard Time|Saratov Standard Time|'
  + 'Singapore Standard Time|South Africa Standard Time|South Sudan Standard Time|Sri Lanka Standard Time|Sudan Standard Time|Syria Standard Time|'
  + 'Taipei Standard Time|Tasmania Standard Time|Tocantins Standard Time|Tokyo Standard Time|Tomsk Standard Time|Tonga Standard Time|'
  + 'Transbaikal Standard Time|Turkey Standard Time|Turks And Caicos Standard Time|US Eastern Standard Time|US Mountain Standard Time|UTC|UTC+12|UTC+13|'
  + 'UTC-02|UTC-08|UTC-09|UTC-11|Ulaanbaatar Standard Time|Venezuela Standard Time|Vladivostok Standard Time|Volgograd Standard Time|'
  + 'W. Australia Standard Time|W. Central Africa Standard Time|W. Europe Standard Time|W. Mongolia Standard Time|West Asia Standard Time|'
  + 'West Bank Standard Time|West Pacific Standard Time|Yakutsk Standard Time|Yukon Standard Time'
).split('|');

/** The name ICU looks for in the folder that ICU_TIMEZONE_FILES_DIR names. */
export const ZONE_TABLE = 'windowsZones.res';

/**
 * ICU's table from the time zones of Windows to those of the world, with one and the same zone for all of them (#513).
 * Chrome has no switch for its time zone: on Windows it asks the system for a name and looks that up in this table
 * (uprv_detectWindowsTimeZone in ICU's wintz.cpp). ICU takes the table from the folder in ICU_TIMEZONE_FILES_DIR before its own,
 * and Chrome hands the zone it found to every process of its pages. So whatever zone the computer has, or gets while the
 * browser runs, the browser has this one.
 *
 * The file is a resource bundle of format 1.1 (ICU's uresdata.h): a header, the keys, then strings and tables that point at
 * each other by their place in words of four bytes. ICU has read this format since version 3 and reads it still.
 */
export function zoneTable(zone: string): Buffer {
  const INDEXES = 5, TABLE = 2, words: Buffer[] = [], at = new Map<string, number>(), names = [...WINDOWS_ZONES].sort((a, b) => a < b ? -1 : 1);
  const padded = (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(-bytes.length & 3)]), start = 4 * (1 + INDEXES);
  let keys = Buffer.alloc(0);
  for (const key of ['mapTimezones', '001', ...names]) { at.set(key, start + keys.length); keys = Buffer.concat([keys, Buffer.from(`${key}\0`, 'latin1')]); }
  keys = padded(keys);
  let next = (start + keys.length) / 4;
  const put = (bytes: Buffer) => { const here = next; words.push(padded(bytes)); next += words.at(-1)!.length / 4; return here; };
  const table = (items: Array<[key: string, resource: number]>) => {
    const head = Buffer.alloc(2 + 2 * items.length), rest = Buffer.alloc(4 * items.length);
    head.writeUInt16LE(items.length);
    items.forEach(([key, resource], index) => { head.writeUInt16LE(at.get(key)!, 2 + 2 * index); rest.writeUInt32LE(resource, 4 * index); });
    return TABLE * 2 ** 28 + put(Buffer.concat([padded(head), rest]));
  };
  const length = Buffer.alloc(4);
  length.writeInt32LE(zone.length);
  // "001" is the world: the row for a computer of any country.
  const everywhere = table([['001', put(Buffer.concat([length, Buffer.from(`${zone}\0`, 'utf16le')]))]]);
  const root = table([['mapTimezones', table(names.map(name => [name, everywhere]))]]);
  const top = Buffer.alloc(start);
  [root, INDEXES, start / 4 + keys.length / 4, next, next, names.length].forEach((value, index) => top.writeUInt32LE(value, 4 * index));
  // The size of this header, two marks, the size of what follows, little-endian, ASCII, two bytes a character; the format and its version.
  const info = Buffer.alloc(32);
  info.writeUInt16LE(32); info.set([0xda, 0x27], 2); info.writeUInt16LE(20, 4); info[10] = 2; info.write('ResB', 12, 'latin1'); info.set([1, 1, 0, 0, 1], 16);
  return Buffer.concat([info, top, keys, ...words]);
}
