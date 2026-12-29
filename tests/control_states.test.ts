import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refLines, type PerceptionHarness } from './fixtures/perception.js';

// What a person sees by the look of a control, a snapshot has to say: whether it is ticked, held down, chosen or switched off.
const PAGE = `<title>-</title><body><button role="switch" aria-checked="true">Dark mode</button><button role="checkbox" aria-checked="mixed">Select all</button><div role="radio" aria-checked="false" tabindex="0">Blue</div>
    <button role="tab" aria-selected="true">Overview</button><button role="tab" aria-selected="false">Details</button><button aria-pressed="true">Bold</button><button aria-pressed="false">Italic</button>
    <button disabled>Pay now</button><button aria-disabled="true">Next step</button><input aria-label="Name" disabled value="Bob"><input aria-label="Code" readonly value="77"><fieldset disabled><input aria-label="Inside"></fieldset>
    <input type="checkbox" aria-label="Half" id="half"><select aria-label="Size" disabled><option>S</option></select><select aria-label="Languages" multiple><option selected>French</option><option>German</option><option selected>Dutch</option></select>
    <input type="range" min="0" max="10" value="4" aria-label="Volume"><div role="slider" aria-valuenow="30" aria-valuetext="30 euros" aria-valuemin="0" aria-valuemax="100" tabindex="0" aria-label="Price" style="height:20px"></div>
    <a href="/a" aria-current="page">Home</a><input aria-label="Mail" aria-invalid="true" value="x@"><div role="menuitemcheckbox" aria-checked="true">Show grid</div>
    <ul role="listbox" aria-label="Colours"><li role="option" aria-selected="true">Red</li><li role="option">Green</li></ul>
    <button role="combobox" aria-label="City" aria-expanded="false">Rome</button><button role="combobox" aria-label="Fruit" aria-expanded="true" aria-controls="fruits" aria-activedescendant="pear">Apple</button><ul role="listbox" id="fruits"><li role="option" aria-selected="true">Apple</li><li role="option" id="pear">Pear</li></ul>
    <script>half.indeterminate = true</script></body>`;
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ '/page': PAGE }); });
after(async () => { await h.close(); });

test('the state of a control is the one it shows', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/page'), { text } = await h.runtime.snapshot(id);
  assert.deepEqual(refLines(text).map(line => line.replace(/^\[ref=e\d+\] /, '')), ['switch "Dark mode" checked', 'checkbox "Select all" mixed', 'radio "Blue" unchecked', 'tab "Overview" selected', 'tab "Details"', 'button "Bold" pressed', 'button "Italic" not pressed',
    'button "Pay now" disabled', 'button "Next step" disabled', 'text "Name" filled value="Bob" disabled', 'text "Code" filled value="77" read-only', 'text "Inside" empty disabled',
    'checkbox "Half" mixed', 'select "Size" selected="S" options=["S"] disabled', 'select "Languages" selected="French", "Dutch" options=["French", "German", "Dutch"]',
    'range "Volume" filled value="4" (0 to 10)', 'slider "Price" filled value="30 euros" (0 to 100)', 'a "Home" current', 'text "Mail" filled value="x@" invalid', 'menuitemcheckbox "Show grid" checked',
    'option "Red" selected', 'option "Green"', 'combobox "City" selected="Rome" expanded=false', 'combobox "Fruit" selected="Apple" options=["Apple", "Pear"]', 'option "Apple" selected', 'option "Pear"']);
});
