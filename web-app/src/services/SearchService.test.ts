import { CardNote } from '@/model/CardNote';
import { Page } from '@/model/Page';
import { SearchService, parseHighlightSegments } from '@/services/SearchService';

test('searchNotes returns safe text segments for notes containing HTML/script payloads', async () => {
    const service = new SearchService();
    const page = new Page({ id: 'p1', parent_id: '', path: 'p1.canvas.html', created: '', modified: '' });
    const xssText = 'Check <img src=x onerror=alert(1)> payload';
    const note = new CardNote({
        id: 'n1',
        parent_id: 'p1',
        geometry: [0, 0, 100, 50],
        style: { color_role: 'on_surface', background_color_role: 'surface' },
        content: { text: xssText },
        metadata: {},
        created: '',
        modified: '',
    });

    await service.initializeIndices([note], [page]);
    const results = service.searchNotes('payload');

    expect(results).toHaveLength(1);
    expect(results[0].id).toBe('n1');
    // Rejoined text preserves the literal HTML string without injecting <mark> HTML tags.
    expect(results[0].segments.map(s => s.text).join('')).toBe(xssText);
    expect(results[0].segments.some(s => s.match && s.text.toLowerCase() === 'payload')).toBe(true);
    expect(results[0].segments.some(s => !s.match && s.text.includes('<img src=x onerror=alert(1)>'))).toBe(true);

    // Marker parser handles multiple matches and strips nothing from plain text.
    expect(parseHighlightSegments('a \uE000<b>\uE001 c \uE000d\uE001')).toEqual([
        { text: 'a ', match: false },
        { text: '<b>', match: true },
        { text: ' c ', match: false },
        { text: 'd', match: true },
    ]);
});
