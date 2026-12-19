import { describe, expect, it } from 'vitest';
import { guessColumns, importProblems, importRows, isShouted, titleCaseName, toImportSheet } from '../src/studentImport';

/** What the screen shows first: the sheet read with the columns guessed. */
const read = (grid: string[][]) => {
  const sheet = toImportSheet(grid);
  return importRows(sheet, guessColumns(sheet)).map((r) => [r.line, r.name, r.email]);
};

describe('finding the student in a sheet of somebody else’s making', () => {
  it('takes the student’s address, not the one that paid', () => {
    // A Zeffy export: the buyer beside the student, billing address first.
    expect(
      read([
        ['Order ID', 'Billing name', 'Billing email', 'Student full name', 'Student email', 'Amount'],
        ['1', 'Omar Khan', 'omar@example.com', 'Aminah Khan', 'aminah@example.com', '120'],
        ['2', 'Omar Khan', 'omar@example.com', 'Bilal Khan', 'bilal@example.com', '120'],
      ]),
    ).toEqual([
      [2, 'Aminah Khan', 'aminah@example.com'],
      [3, 'Bilal Khan', 'bilal@example.com'],
    ]);
  });

  it('takes a billing address when it is the only one', () => {
    expect(read([['Name', 'Billing email'], ['Aminah Khan', 'a@example.com']])).toEqual([[2, 'Aminah Khan', 'a@example.com']]);
  });

  it('joins a first and a last name', () => {
    expect(read([['Email', 'Last Name', 'First Name'], ['a@example.com', 'Khan', 'Aminah']])).toEqual([[2, 'Aminah Khan', 'a@example.com']]);
  });

  it('passes over a title above the table, and keeps the file’s own row numbers', () => {
    expect(read([['Autumn sign-ups'], [], ['Full name', 'Email'], ['Aminah', 'a@example.com'], ['', ''], ['Bilal', 'b@example.com']])).toEqual([
      [4, 'Aminah', 'a@example.com'],
      [6, 'Bilal', 'b@example.com'],
    ]);
  });

  it('reads a sheet with no headings', () => {
    expect(read([['Aminah Khan', 'a@example.com'], ['Bilal Ali', 'b@example.com']])).toEqual([
      [1, 'Aminah Khan', 'a@example.com'],
      [2, 'Bilal Ali', 'b@example.com'],
    ]);
  });

  it('does not take a course or a username for the student’s name', () => {
    const sheet = toImportSheet([['Course name', 'Username', 'Name', 'E-mail'], ['Hikam Foundations', 'aminah k', 'Aminah Khan', 'a@example.com']]);
    expect(guessColumns(sheet)).toEqual({ name: 2, email: 3 });
  });
});

/*
 * EVERY WAY A SHEET HEADS ITS NAMES, one row each: the headings a form, a shop
 * or a person writes, with a decoy beside the student's own columns. A wrong
 * guess shows as names that look right at a glance, so each is held to the
 * student's name whole, and not only to the column it came from.
 */
describe('whose name, whatever the headings', () => {
  const EMAIL = 'aminah@example.com';
  const sheets: [string, string[], string[]][] = [
    ['one column asking for both', ['Timestamp', 'First and Last Name', 'Email Address'], ['9/1/2026', 'Aminah Khan', EMAIL]],
    ['a full name explained', ['Full Name (First and Last)', 'Email'], ['Aminah Khan', EMAIL]],
    ['a product beside the two', ['First Name', 'Last Name', 'Email', 'Product Name'], ['Aminah', 'Khan', EMAIL, 'Arabic Level One']],
    ['a husband beside the two', ['First name', 'Last name', 'Husband name', 'Email'], ['Aminah', 'Khan', 'Omar Siddiqui', EMAIL]],
    ['a shop’s order', ['Order ID', 'Email', 'Lineitem name', 'Billing Name', 'Shipping Name'], ['1', EMAIL, 'Hikam Foundations', 'Aminah Khan', '']],
    ['a question with “first” in it', ['Is this your first class with us?', 'First name', 'Last name', 'Email'], ['Yes it is', 'Aminah', 'Khan', EMAIL]],
    ['a question with “last” in it', ['Email', 'When did you last attend?', 'First name', 'Last name'], [EMAIL, 'Last autumn', 'Aminah', 'Khan']],
    ['underscores', ['first_name', 'last_name', 'email'], ['Aminah', 'Khan', EMAIL]],
    ['words run together', ['FirstName', 'LastName', 'EmailAddress'], ['Aminah', 'Khan', EMAIL]],
    ['words run together, small', ['Firstname', 'Lastname', 'E-mail'], ['Aminah', 'Khan', EMAIL]],
    ['only First and Last', ['First', 'Last', 'Email'], ['Aminah', 'Khan', EMAIL]],
    ['given and family names', ['Given name', 'Family name', 'Email'], ['Aminah', 'Khan', EMAIL]],
    ['a surname', ['Surname', 'First name', 'Email'], ['Khan', 'Aminah', EMAIL]],
    ['a question', ['What is your name?', 'What is your email?'], ['Aminah Khan', EMAIL]],
    ['a payer’s full name beside the student’s two', ['Payer full name', 'Student first name', 'Student last name', 'Email'], ['Omar Siddiqui', 'Aminah', 'Khan', EMAIL]],
    ['a parent’s two beside the student’s one', ['Parent first name', 'Parent last name', 'Student name', 'Email'], ['Omar', 'Siddiqui', 'Aminah Khan', EMAIL]],
    ['an exact Name beside a company', ['Company name', 'Name', 'Email'], ['Siddiqui Foods', 'Aminah Khan', EMAIL]],
  ];
  it.each(sheets)('%s', (_what, headers, cells) => {
    expect(read([headers, cells])).toEqual([[2, 'Aminah Khan', EMAIL]]);
  });
});

/*
 * AND WHATEVER STANDS BESIDE IT. Every way a heading names the student, with
 * every column that is not them, on either side. The rules weigh a heading
 * against the others in its sheet, so a sample sheet shows one weighing and
 * this shows them all: correcting the guess for a product's name once gave
 * every student their emergency contact's.
 */
describe('the student, beside anybody or anything else', () => {
  const names: [string[], string[]][] = [
    [['Name'], ['Aminah Khan']],
    [['Full name'], ['Aminah Khan']],
    [['Your Name'], ['Aminah Khan']],
    [['Name (required)'], ['Aminah Khan']],
    [['Student name'], ['Aminah Khan']],
    [['Applicant Name'], ['Aminah Khan']],
    [['Member Name'], ['Aminah Khan']],
    [['What is your name?'], ['Aminah Khan']],
    [['First and Last Name'], ['Aminah Khan']],
    [['Full name (as on your profile)'], ['Aminah Khan']],
    [['First name', 'Last name'], ['Aminah', 'Khan']],
    [['Name (First)', 'Name (Last)'], ['Aminah', 'Khan']],
    [['Given Names', 'Surname'], ['Aminah', 'Khan']],
    [['First Names', 'Last Name'], ['Aminah', 'Khan']],
    [['First (Given) Name', 'Last (Family) Name'], ['Aminah', 'Khan']],
    [['First and Middle Name', 'Last Name'], ['Aminah', 'Khan']],
    [['first_name', 'last_name'], ['Aminah', 'Khan']],
    [['Student First', 'Student Last'], ['Aminah', 'Khan']],
    [['What is your first name?', 'What is your last name?'], ['Aminah', 'Khan']],
  ];
  const others: [string[], string[]][] = [
    [[], []],
    [['Emergency Contact First Name', 'Emergency Contact Last Name'], ['Yusuf', 'Siddiqui']],
    [['Emergency Contact Name'], ['Yusuf Siddiqui']],
    [['Billing First Name', 'Billing Last Name'], ['Yusuf', 'Siddiqui']],
    [['Billing Full Name'], ['Yusuf Siddiqui']],
    [['Father First Name', 'Father Last Name'], ['Yusuf', 'Siddiqui']],
    [['Husband name'], ['Yusuf Siddiqui']],
    [['Product Name'], ['Arabic Level One']],
    [['Course name'], ['Hikam Foundations']],
    [['Is this your first class with us?', 'When did you last attend?'], ['Yes it is', 'Last autumn']],
    [['What was the name of your first teacher?'], ['Yusuf Siddiqui']],
    [['City'], ['Sugar Land']],
  ];
  it.each(names)('%j', (headers, cells) => {
    const wrong: unknown[] = [];
    for (const [h, c] of others) {
      for (const sheet of [
        [[...headers, 'Email', ...h], [...cells, 'aminah@example.com', ...c]],
        [[...h, 'Email', ...headers], [...c, 'aminah@example.com', ...cells]],
      ]) {
        const name = read(sheet)[0]?.[1];
        if (name !== 'Aminah Khan') wrong.push([sheet[0], name]);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('a name column is chosen only when the heading clearly asks for one', () => {
  const EMAIL = 'aminah@example.com';
  it.each([
    [
      'a first language and last qualification beside the name',
      ['Your Name', 'Email', 'Gender', 'First language', 'Last qualification'],
      ['Aminah Khan', EMAIL, 'F', 'Urdu', 'Bachelors'],
    ],
    ['first time and last class beside the name', ['Email', 'Your Name', 'First time?', 'Last class'], [EMAIL, 'Aminah Khan', 'Yes', 'None']],
    ['first language before First and Last', ['First language', 'First', 'Last', 'Email'], ['Urdu', 'Aminah', 'Khan', EMAIL]],
  ])('%s', (_what, headers, cells) => {
    expect(read([headers, cells])).toEqual([[2, 'Aminah Khan', EMAIL]]);
  });

  it('leaves the name to staff when only a lone Student column looks like one', () => {
    const sheet = toImportSheet([
      ['Student', 'Email', 'First time?'],
      ['Aminah Khan', EMAIL, 'Yes'],
    ]);
    expect(guessColumns(sheet)).toEqual({ name: null, email: 1 });
  });

  it('does not read a buyer’s name from a venue, coupon or category', () => {
    for (const decoy of ['Venue Name', 'Coupon Name', 'Category Name']) {
      expect(read([['Buyer First Name', 'Buyer Last Name', 'Buyer Email', decoy], ['Aminah', 'Khan', EMAIL, 'Main Hall']])).toEqual([
        [2, 'Aminah Khan', EMAIL],
      ]);
      expect(read([['Billing First Name', 'Billing Last Name', 'Billing Email', decoy], ['Aminah', 'Khan', EMAIL, 'Main Hall']])).toEqual([
        [2, 'Aminah Khan', EMAIL],
      ]);
    }
  });

  it('keeps the student’s name over other participants and over the person who referred them', () => {
    expect(
      read([
        ['Full name', 'Email', 'Names of other participants'],
        ['Aminah Khan', EMAIL, 'Zayd Ali'],
        ['Bilal Ali', 'bilal@example.com', ''],
      ]),
    ).toEqual([
      [2, 'Aminah Khan', EMAIL],
      [3, 'Bilal Ali', 'bilal@example.com'],
    ]);
    expect(read([['Full name', 'Email', 'Name of student who told you about us'], ['Aminah Khan', EMAIL, 'Zayd Ali']])).toEqual([
      [2, 'Aminah Khan', EMAIL],
    ]);
    expect(
      read([['First name', 'Last name', 'Email', 'Name of student who told you about us'], ['Aminah', 'Khan', EMAIL, 'Zayd Ali']]),
    ).toEqual([[2, 'Aminah Khan', EMAIL]]);
  });

  it('keeps the pair over a question with first and last in it', () => {
    expect(
      read([['First name', 'Last name', 'Email', 'Was our last class your first?'], ['Aminah', 'Khan', EMAIL, 'Yes it was']]),
    ).toEqual([[2, 'Aminah Khan', EMAIL]]);
  });

  it('prefers a plain Name heading to a certificate one', () => {
    expect(read([['Name', 'Email', 'Student Name on certificate'], ['Aminah Khan', EMAIL, 'Aminah K']])).toEqual([
      [2, 'Aminah Khan', EMAIL],
    ]);
  });

  it('leaves a name or an email to staff when two headings genuinely disagree', () => {
    const disagree = toImportSheet([
      ['Name', 'Full name', 'Email', 'Email Address'],
      ['Aminah Khan', 'A. Khan', EMAIL, 'other@example.com'],
    ]);
    expect(guessColumns(disagree)).toEqual({ name: null, email: null });
    const agree = toImportSheet([
      ['Name', 'Full name', 'Email', 'Email Address'],
      ['Aminah Khan', 'Aminah Khan', EMAIL, EMAIL],
    ]);
    expect(guessColumns(agree)).toEqual({ name: 0, email: 2 });
  });
});

describe('a heading that names a role and the student is the role’s', () => {
  it('keeps a parent’s or guardian’s address and name from the student’s', () => {
    for (const heading of ['Parent of student email', 'Student’s parent email', 'Guardian email for student', 'Student parent email', 'Student billing email']) {
      expect(read([['Name', heading, 'Email'], ['Aminah Khan', 'parent@example.com', 'aminah@example.com']])).toEqual([
        [2, 'Aminah Khan', 'aminah@example.com'],
      ]);
    }
    for (const heading of ['Parent of student name', 'Student guardian name']) {
      expect(read([['Name', heading, 'Email'], ['Aminah Khan', 'Omar Khan', 'aminah@example.com']])).toEqual([
        [2, 'Aminah Khan', 'aminah@example.com'],
      ]);
    }
  });
});

describe('a name column is not inferred from a blank heading beside other columns', () => {
  it('does not take an unheaded column for the name over a stated one', () => {
    expect(read([['Billing Full Name', 'Email', ''], ['Omar Khan', 'o@x.com', 'Sugar Land']])).toEqual([[2, 'Omar Khan', 'o@x.com']]);
    expect(read([['Name', 'Email', ''], ['Aminah Khan', 'a@x.com', 'Sugar Land']])).toEqual([[2, 'Aminah Khan', 'a@x.com']]);
  });

  it('leaves a headless sheet with more than a name and an address to staff', () => {
    const sheet = toImportSheet([
      ['Aminah', 'Khan', 'a@x.com', 'Hikam Foundations'],
      ['Bilal', 'Ali', 'b@x.com', 'Hikam Foundations'],
    ]);
    expect(guessColumns(sheet)).toEqual({ name: null, email: 2 });
  });
});

describe('the address column is the student’s, and filled for the sheet', () => {
  it('keeps the plain Email column over one for a second participant', () => {
    expect(
      read([
        ['Name', 'Email', 'Second participant email'],
        ['Aminah Khan', 'aminah@example.com', ''],
        ['Bilal Ali', 'bilal@example.com', 'zayd@example.com'],
      ]),
    ).toEqual([
      [2, 'Aminah Khan', 'aminah@example.com'],
      [3, 'Bilal Ali', 'bilal@example.com'],
    ]);
  });

  it('does not take an address that belongs to someone else in the household', () => {
    expect(
      read([
        ['Email', 'Email of another student in your household', 'Name'],
        ['a@x.com', '', 'Aminah Khan'],
        ['b@x.com', 'zz@x.com', 'Bilal Ali'],
      ]),
    ).toEqual([
      [2, 'Aminah Khan', 'a@x.com'],
      [3, 'Bilal Ali', 'b@x.com'],
    ]);
  });
});

describe('a title above the table that fills two cells', () => {
  it('is passed over whether or not it holds an address', () => {
    const withAddress = [
      ['Autumn 2026', 'admin@example.com'],
      ['Full name', 'Email'],
      ['Aminah Khan', 'a@example.com'],
      ['Bilal Ali', 'b@example.com'],
    ];
    expect(read(withAddress)).toEqual([
      [3, 'Aminah Khan', 'a@example.com'],
      [4, 'Bilal Ali', 'b@example.com'],
    ]);
    const withTitle = [
      ['Autumn 2026', 'Student list'],
      ['Full name', 'Email'],
      ['Aminah Khan', 'a@example.com'],
      ['Bilal Ali', 'b@example.com'],
    ];
    expect(read(withTitle)).toEqual([
      [3, 'Aminah Khan', 'a@example.com'],
      [4, 'Bilal Ali', 'b@example.com'],
    ]);
  });

  it('is passed over above a header that also has columns the app does not read', () => {
    expect(
      read([
        ['Autumn 2026', 'Class list'],
        ['Order ID', 'Full name', 'Email', 'Amount'],
        ['1', 'Aminah Khan', 'aminah@example.com', '100'],
      ]),
    ).toEqual([[3, 'Aminah Khan', 'aminah@example.com']]);
    expect(
      read([
        ['Autumn 2026', 'Class list'],
        ['Full name', 'Billing email'],
        ['Aminah Khan', 'aminah@example.com'],
      ]),
    ).toEqual([[3, 'Aminah Khan', 'aminah@example.com']]);
  });
});

describe('what is a heading row and what is data', () => {
  it('does not take a headerless data row that mentions email as the headings', () => {
    const sheet = toImportSheet([
      ['Aminah Khan', 'aminah@example.com'],
      ['Bilal Ali', 'No email'],
    ]);
    expect(sheet.headers).toEqual(['Column A', 'Column B']);
    expect(sheet.rows.map((r) => r.line)).toEqual([1, 2]);
    expect(importProblems(importRows(sheet, guessColumns(sheet))).get(2)).toBe('Not an email address.');
  });

  it('skips a two-cell title above camelCase or underscore headings', () => {
    expect(
      read([
        ['Autumn 2026', 'Class list'],
        ['first_name', 'last_name', 'email_address'],
        ['Aminah', 'Khan', 'aminah@example.com'],
      ]),
    ).toEqual([[3, 'Aminah Khan', 'aminah@example.com']]);
    expect(
      read([
        ['Autumn 2026', 'Student Names'],
        ['firstName', 'lastName', 'studentEmail'],
        ['Aminah', 'Khan', 'aminah@example.com'],
      ]),
    ).toEqual([[3, 'Aminah Khan', 'aminah@example.com']]);
  });
});

describe('the student’s own relation or a qualifying aside', () => {
  it('does not let a certificate name outrank a plain Name column', () => {
    expect(read([['Student name (certificate)', 'Name', 'Email'], ['Aminah K', 'Aminah Khan', 'aminah@example.com']])).toEqual([
      [2, 'Aminah Khan', 'aminah@example.com'],
    ]);
  });
  it('takes a child’s, ward’s or daughter’s name over a parent’s', () => {
    for (const own of ['Student name (English)', 'Child name', 'Ward name', 'Daughter’s Name', 'Son name']) {
      expect(
        read([
          [own, 'Parent name', 'Parent email', 'Student email'],
          ['Aminah Khan', 'Omar Khan', 'omar@example.com', 'aminah@example.com'],
        ]),
      ).toEqual([[2, 'Aminah Khan', 'aminah@example.com']]);
    }
  });

  it('ignores a middle-name column and keeps the first and last names', () => {
    expect(read([['First Name', 'Middle Name', 'Last Name', 'Email'], ['Aminah', 'Zahra', 'Khan', 'a@example.com']])).toEqual([
      [2, 'Aminah Khan', 'a@example.com'],
    ]);
  });
});

describe('checking the rows', () => {
  it('lets a name repeat and an address not, whatever its capitals', () => {
    const problems = importProblems([
      { line: 2, name: 'Ali Khan', email: 'ali@example.com' },
      { line: 3, name: 'Ali Khan', email: 'ali.k@example.com' },
      { line: 4, name: 'A. Khan', email: 'ALI@example.com' },
    ]);
    expect([...problems]).toEqual([[4, 'The same email address as row 2.']]);
  });

  it('says what each row is missing', () => {
    const problems = importProblems([
      { line: 2, name: '', email: 'a@example.com' },
      { line: 3, name: 'Bilal', email: '' },
      { line: 4, name: 'Chandni', email: 'chandni at example.com' },
      { line: 5, name: 'Dawud', email: 'dawud@oursabeel.com' },
      { line: 6, name: 'Esma', email: 'esma@example.com' },
    ]);
    expect([...problems.keys()]).toEqual([2, 3, 4, 5]);
  });
});

describe('capitals', () => {
  it('puts a shouted name right, hyphens and apostrophes included', () => {
    expect(isShouted('AMINAH AL-KHATIB')).toBe(true);
    expect(titleCaseName("AMINAH AL-KHATIB O'NEIL")).toBe("Aminah Al-Khatib O'Neil");
  });

  it('leaves a name that is already right, and one in a script with no capitals', () => {
    expect(isShouted('Aminah McDonald')).toBe(false);
    expect(isShouted('آمنة خان')).toBe(false);
  });
});

/*
 * NEVER A WRONG ONE IN SILENCE. A column left unguessed costs a tap; a wrong
 * one gives every student a relative's name or a payer's address with each
 * row looking right. Each of these was read wrongly once.
 */
describe('somebody else’s details never stand in for the student’s', () => {
  const E = 'a@example.com';
  it.each([
    ['a father beside a bare Student column', ['Student', "Father's Name", 'Email'], ['Aminah Khan', 'Imran Khan', E]],
    ['a mother beside a bare Student column', ['Student', "Mother's name", 'Email'], ['Aminah Khan', 'Sara Khan', E]],
    ['an emergency contact beside a Learner', ['Learner', 'Email', 'Emergency contact name'], ['Aminah Khan', E, 'Yusuf Ali']],
    ['a parent beside a numbered child', ['Child 1 name', 'Parent name', 'Email'], ['Aminah Khan', 'Imran Khan', E]],
  ])('%s', (_what, headers, cells) => {
    const [[, name]] = read([headers, cells]);
    expect(name).not.toBe(cells[1] === E ? cells[2] : cells[1]);
    expect(['', 'Aminah Khan']).toContain(name);
  });

  it('takes no guardian’s address for a pupil', () => {
    const sheet = toImportSheet([['Pupil', 'Guardian Name', 'Guardian Email'], ['Aminah Khan', 'Imran Khan', 'imran@example.com']]);
    expect(guessColumns(sheet)).toEqual({ name: null, email: null });
  });

  it('takes no payer’s address where the student’s own is filled in for a few', () => {
    const sheet = toImportSheet([
      ['Student Name', 'Student Email', 'Payer Name', 'Payer Email'],
      ['Ali Z', 'ali@example.com', 'Zaid Z', 'zz@example.com'],
      ['Bilal Y', '', 'Yusuf Y', 'yy@example.com'],
      ['Omar X', '', 'Imran X', 'xx@example.com'],
      ['Sami W', '', 'Hamza W', 'ww@example.com'],
    ]);
    expect(guessColumns(sheet).email).toBeNull();
  });

  it('takes no parent’s address for a student named in their own columns', () => {
    const sheet = toImportSheet([['Student First Name', 'Student Last Name', 'Parent/Guardian Email'], ['Aminah', 'Khan', 'imran@example.com']]);
    expect(guessColumns(sheet)).toEqual({ name: [0, 1], email: null });
  });
});

describe('a first name is never taken for the whole', () => {
  it.each([
    [['Name', 'Surname', 'Email']],
    [['Name', 'Last name', 'Email']],
    [['Name', 'Family Name', 'Email']],
  ])('%j reads the two together', (headers) => {
    expect(read([headers, ['Aminah', 'Khan', 'a@example.com']])).toEqual([[2, 'Aminah Khan', 'a@example.com']]);
  });

  it('keeps a whole name that already ends with the surname beside it', () => {
    expect(read([['Name', 'Surname', 'Email'], ['Aminah Khan', 'Khan', 'a@example.com']])).toEqual([[2, 'Aminah Khan', 'a@example.com']]);
  });

  it.each([[['First Name', 'Second Name', 'Email']], [['Forename', 'Surname (if different)', 'Email']]])('%j is left to staff', (headers) => {
    expect(guessColumns(toImportSheet([headers, ['Aminah', 'Khan', 'a@example.com']])).name).toBeNull();
  });
});

describe('a list with no headings keeps its first student', () => {
  it('with no address, as a row to put right', () => {
    expect(read([['Aminah Khan', ''], ['Bilal Ali', 'b@example.com']])).toEqual([
      [1, 'Aminah Khan', ''],
      [2, 'Bilal Ali', 'b@example.com'],
    ]);
  });
  it('with an address mistyped', () => {
    expect(read([['Aminah Khan', 'aminah@gmail'], ['Bilal Ali', 'b@example.com']])).toEqual([
      [1, 'Aminah Khan', 'aminah@gmail'],
      [2, 'Bilal Ali', 'b@example.com'],
    ]);
  });
});

