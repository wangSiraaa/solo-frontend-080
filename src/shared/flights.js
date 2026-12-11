// 当日（2026-12-11）机场冷链货站航班总览定义。
// 机坪腹舱配额与危品禁运开关的初始态势由 StationStore 持有，可在放行端实时演练。

export const SERVICE_DATE = '2026-12-11';
export const SERVICE_DATE_COMPACT = '20261211';

export const FLIGHTS = [
  {
    id: 'F1',
    flightNo: 'CA1831',
    airline: '中国国航',
    route: '上海浦东 PVG → 新加坡 SIN',
    depTime: '06:50',
    arrTime: '12:40',
    aircraft: 'B77F',
    bellyCapacityKg: 9600,
    bellyUsedKg: 6120,
    dgProhibited: false,
    tempBias: 0.15,
    cargoKind: '生鲜水产 / 医药冷链'
  },
  {
    id: 'F2',
    flightNo: 'MU5108',
    airline: '东方航空',
    route: '上海浦东 PVG → 东京成田 NRT',
    depTime: '08:15',
    arrTime: '11:35',
    aircraft: 'A330F',
    bellyCapacityKg: 7200,
    bellyUsedKg: 5880,
    dgProhibited: false,
    tempBias: -0.25,
    cargoKind: '进口水果 / 疫苗'
  },
  {
    id: 'F3',
    flightNo: 'CX367',
    airline: '国泰航空',
    route: '上海浦东 PVG → 香港 HKG',
    depTime: '09:40',
    arrTime: '12:55',
    aircraft: 'B747F',
    bellyCapacityKg: 11000,
    bellyUsedKg: 10150,
    dgProhibited: false,
    tempBias: 0.05,
    cargoKind: '速冻肉禽 / 海鲜'
  },
  {
    id: 'F4',
    flightNo: 'EY867',
    airline: '阿提哈德航空',
    route: '上海浦东 PVG → 阿布扎比 AUH',
    depTime: '13:20',
    arrTime: '19:05',
    aircraft: 'B789',
    bellyCapacityKg: 8400,
    bellyUsedKg: 3200,
    dgProhibited: false,
    tempBias: 0.4,
    cargoKind: '乳制品 / 生物制剂'
  },
  {
    id: 'F5',
    flightNo: 'JL872',
    airline: '日本航空',
    route: '上海浦东 PVG → 大阪 KIX',
    depTime: '17:05',
    arrTime: '20:10',
    aircraft: 'B767F',
    bellyCapacityKg: 6800,
    bellyUsedKg: 2100,
    dgProhibited: false,
    tempBias: -0.1,
    cargoKind: '鲜活水产 / 花卉'
  },
  {
    id: 'F6',
    flightNo: 'EK303',
    airline: '阿联酋航空',
    route: '上海浦东 PVG → 迪拜 DXB',
    depTime: '23:55',
    arrTime: '05:40(+1)',
    aircraft: 'A380',
    bellyCapacityKg: 12000,
    bellyUsedKg: 4600,
    dgProhibited: false,
    tempBias: 0.2,
    cargoKind: '冷链综合货邮'
  }
];

export function flightById(id) {
  return FLIGHTS.find((f) => f.id === id) || null;
}
