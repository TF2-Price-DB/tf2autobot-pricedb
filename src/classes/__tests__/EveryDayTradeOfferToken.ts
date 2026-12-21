import axios from 'axios';
import type Bot from '../Bot';
import Listings from '../Listings';
import log from '../../lib/logger';

jest.mock('../Bot', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('axios');

const token = 'Ab0_-xyz';
const request = jest.fn();

function setup(partner = '39734272') {
    jest.resetAllMocks();
    const post = jest.fn().mockResolvedValue({ data: { token: 'access' } });
    request.mockResolvedValue({ data: { success: true } });
    jest.mocked(axios).create.mockReturnValue({ post, request } as unknown as ReturnType<typeof axios.create>);
    const listings = new Listings({
        options: { everyDayEnable: true, everyDayApiKey: 'key', details: {} },
        client: { steamID: { accountid: 39734272 } },
        tradeOfferUrl: `https://steamcommunity.com/tradeoffer/new/?partner=${partner}&token=${token}`
    } as unknown as Bot);
    listings.configureEveryDay();
    return listings;
}

afterEach(() => jest.restoreAllMocks());

test('saves the Steam token before making the trade URL public with the same bearer token', async () => {
    await setup().syncEveryDayTradeOfferToken();
    const headers = { Authorization: 'Bearer access' };
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(1, {
        method: 'POST',
        url: '/api/v2/trade-offer-token',
        headers,
        data: { token }
    });
    expect(request).toHaveBeenNthCalledWith(2, {
        method: 'POST',
        url: '/api/v2/trade-offer-url-visibility',
        headers,
        data: { visibility: 'public' }
    });
});

test('does not make the previous token public when saving the new token fails', async () => {
    const listings = setup();
    jest.spyOn(log, 'warn').mockImplementation(() => log);
    request.mockResolvedValueOnce({ data: { success: false } });
    await listings.syncEveryDayTradeOfferToken();
    expect(request).toHaveBeenCalledTimes(1);
});

test('skips a cached URL belonging to another Steam account', async () => {
    const listings = setup('39734273');
    jest.spyOn(log, 'warn').mockImplementation(() => log);
    await listings.syncEveryDayTradeOfferToken();
    expect(request).not.toHaveBeenCalled();
});

test('reports a visibility failure without exposing the token or breaking startup', async () => {
    const listings = setup();
    const warning = jest.spyOn(log, 'warn').mockImplementation(() => log);
    request.mockResolvedValueOnce({ data: { success: true } }).mockRejectedValueOnce(new Error(token));
    await listings.syncEveryDayTradeOfferToken();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('public'));
    expect(JSON.stringify(warning.mock.calls)).not.toContain(token);
});
