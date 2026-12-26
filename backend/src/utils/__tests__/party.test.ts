import { describe, expect, it } from 'vitest';
import {
  describeParty,
  detectPartyAdjustment,
  parsePartyFromFreeText,
  partyHeadcount,
  partyRoomCount,
} from '../party.ts';

describe('自由文本同行人数解析', () => {
  it('「2大1小，孩子6岁」解析为 2 成人 + 1 儿童，并记录儿童年龄', () => {
    const party = parsePartyFromFreeText('我们2大1小，孩子6岁');
    expect(party).toMatchObject({ adults: 2, children: 1, seniors: 0 });
    expect(party?.child_ages).toEqual([6]);
  });

  it('「两个大人一个小孩」中文数字同样可解析', () => {
    const party = parsePartyFromFreeText('两个大人一个小孩');
    expect(party).toMatchObject({ adults: 2, children: 1 });
  });

  it('「一家三口，带老人」补足成人数并把老人单独计数', () => {
    const party = parsePartyFromFreeText('一家三口，带老人');
    expect(party?.adults).toBe(2);
    expect(party?.seniors).toBe(1);
    expect(partyHeadcount(party)).toBe(3);
  });

  it('「共4人」没有年龄结构时按全成人计', () => {
    expect(parsePartyFromFreeText('我们一共4人')).toMatchObject({ adults: 4, children: 0, seniors: 0 });
  });

  it('「70岁老人和8岁孩子」按年龄自动分档', () => {
    const party = parsePartyFromFreeText('70岁老人和8岁孩子一起去');
    expect(party?.seniors).toBe(1);
    expect(party?.children).toBe(1);
  });

  it('无人数字样时返回 undefined，避免臆造同行人数', () => {
    expect(parsePartyFromFreeText('想多看博物馆，少走路')).toBeUndefined();
    expect(parsePartyFromFreeText('')).toBeUndefined();
  });
});

describe('对话人数改写识别', () => {
  it('识别显式人数改写指令', () => {
    expect(detectPartyAdjustment('把人数改成4人')?.adults).toBe(4);
    expect(detectPartyAdjustment('我们一家三口，孩子6岁')?.children).toBe(1);
    expect(detectPartyAdjustment('带两位老人')?.seniors).toBe(2);
  });

  it('普通问句里的数字不会误改同行人数', () => {
    expect(detectPartyAdjustment('第2天加2个景点')).toBeUndefined();
    expect(detectPartyAdjustment('门票多少钱')).toBeUndefined();
  });
});

describe('人数折算辅助', () => {
  it('总人数缺省 1 人，房间数按 2 人 1 间', () => {
    expect(partyHeadcount(undefined)).toBe(1);
    expect(partyRoomCount(undefined)).toBe(1);
    expect(partyRoomCount({ adults: 2, children: 1, seniors: 0 })).toBe(1);
    expect(partyRoomCount({ adults: 4, children: 0, seniors: 0 })).toBe(2);
    expect(partyRoomCount({ adults: 2, children: 1, seniors: 2 })).toBe(2);
  });

  it('describeParty 输出可读的人数构成', () => {
    expect(describeParty({ adults: 2, children: 1, seniors: 0 })).toBe('2 成人 + 1 儿童');
    expect(describeParty(undefined)).toBe('');
  });
});
