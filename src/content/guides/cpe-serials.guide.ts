import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import type { ModuleGuide } from './types';

const PAGE = 'src/app/service-orders/cpe-serials/page.tsx';
const INPUT = 'src/components/cpe/CpeSerialInput.tsx';
const ASSIST = 'src/components/cpe/useCpeSerialCheck.tsx';
const RULES = 'src/lib/cpe-serial-rules.ts';
const COLLECTED = 'src/app/service-orders/collected-cpe/page.tsx';

export const CPE_SERIALS_GUIDE: ModuleGuide = {
    id: 'cpe-serials',
    title: 'CPE serials from the SLT CPE Locator',
    purpose:
        'SLT issues CPE devices (ONT / router, IPTV set-top box, phone) with known serial numbers through its CPE Locator, and an order may be '
        + 'completed or upgraded only with a serial SLT issued for that RTOM. Nexus keeps a register of these serials: who holds each one, on which '
        + 'order it is installed, and its full history. Serials are scanned with a barcode scanner or the camera, or typed. Every serial belongs to '
        + 'one RTOM and never moves to another area.',
    watch: [PAGE, INPUT, ASSIST, RULES, COLLECTED, 'src/services/inventory/cpe-serial.service.ts', 'src/services/inventory/collected-cpe.service.ts', 'src/app/api/cpe-serials'],
    glossary: [
        { term: 'CPE', meaning: 'Customer premises equipment: the ONT / router, the IPTV set-top box (STB) and the phone installed at the customer.' },
        { term: 'CPE receipt (CPR)', meaning: 'A record of serials received from SLT, numbered CPR-YYYY-MM-NNNN. The serials go into the RTOM store; a contractor gets one only through the order it is installed on.' },
        { term: 'Issue cycle', meaning: 'Each time SLT issues a serial (the first time, or again after it was taken back or repaired) a new cycle starts. In one cycle a serial is installed once.' },
    ],
    sections: [
        {
            id: 'overview',
            title: 'How CPE serials move',
            summary: 'From SLT into the RTOM store, recorded by the Area Coordinator or QC Officer, then onto an order of a contractor; every step is kept in the serial history.',
            keywords: ['cpe', 'cpe locator', 'serial', 'serials', 'ont', 'router', 'stb', 'set top box', 'phone', 'slt serial', 'barcode', 'qr'],
            page: '/service-orders/cpe-serials',
            steps: [
                'SLT gives the devices for the RTOM, to an Area Coordinator or straight to a contractor. Either way they belong to the RTOM: the Area Coordinator or QC Officer scans their serials into the RTOM store (Record CPE serials from SLT). No contractor is chosen here; the stores do not record CPE.',
                'When an order is completed, the ONT and STB serials are scanned or typed on Confirm Completion; the CPE register says at once whether the serial is an SLT serial of that RTOM. A serial still in the RTOM store is issued to the order\'s contractor (an issue note, MIN) when the order is saved.',
                'Open Service Orders → CPE Serials to see every serial of your RTOMs, its status and who holds it. Click a serial to see its full history.',
            ],
            tips: [
                'Until SLT starts the CPE Locator in an RTOM, the register only shows its answer on Confirm Completion; it does not stop the save ("not blocked yet").',
                'Each RTOM needs its store linked first (the administrator does it in Inventory / Stores, store form, RTOMs).',
            ],
            anchors: [{ file: PAGE, text: 'CPE Serials' }, { file: PAGE, text: 'Latest receipts from SLT' }],
        },
        {
            id: 'direct',
            title: 'Record the CPE serials SLT gave the RTOM (Area Coordinator or QC Officer)',
            summary: 'Scan or enter the serials SLT gave for the RTOM; they go into the RTOM store with a receipt (CPR).',
            keywords: ['record', 'direct', 'contractor', 'issue', 'slt issue', 'small quantity', 'enter serial', 'scan serial', 'area coordinator', 'qc officer', 'denna', 'labuna'],
            page: '/service-orders/cpe-serials',
            requires: RBAC_PERMISSIONS.INVENTORY_CPE_RECEIVE,
            steps: [
                'Open Service Orders → CPE Serials and click Record CPE serials from SLT.',
                'Choose the RTOM and the CPE type (ONT / Router, IPTV STB or Phone). Add the Model and the SLT reference if you have them, and the date in Received on.',
                'Click the serial field and scan each device with the barcode scanner (each scan ends on its own), use the camera button to read a barcode or QR code, or type the serial and press Enter. You can also click Upload Excel to read a list (Template gives the file to fill).',
                'To scan with your phone, click the phone button beside the serial field: a QR code opens. Scan it with the phone camera; a scan page opens on the phone (no sign-in needed). Scan the devices one after another: each serial appears in the list on the computer within a second or two. Click Finish phone scan when done. The link works for 30 minutes and only sends serials to that window.',
                'Click Check the list. Each serial says New serial, Issued again by SLT, or what is wrong (for example a serial of another RTOM, or one already in the register).',
                'Remove or fix the lines in red, then click Save. You get the CPR number; the serials are now in the RTOM store.',
            ],
            tips: [
                'No approval is needed (owner decision). Only the Area Coordinator and the QC Officer record CPE serials, not the stores.',
                'A serial already installed somewhere cannot be added again; when SLT issues a recovered or repaired device again, it starts a new cycle.',
            ],
            anchors: [
                { file: PAGE, text: 'Record CPE serials from SLT' }, { file: PAGE, text: 'Check the list' }, { file: PAGE, text: 'Upload Excel' },
                { file: INPUT, text: 'Scan with the camera' }, { file: INPUT, text: 'Scan with phone' }, { file: 'src/components/cpe/PhoneScanDialog.tsx', text: 'Finish phone scan' },{ file: RULES, text: 'a serial never moves to another area' },
            ],
        },
        {
            id: 'on-order',
            title: 'Scan the CPE serials when completing an order',
            summary: 'On Confirm Completion scan or type the ONT and STB serials; the CPE register answers under each field.',
            keywords: ['complete', 'completion', 'ont serial', 'stb serial', 'scan', 'camera', 'existing', 're-use', 'upgrade', 'check serial'],
            page: '/service-orders/work-order',
            requires: RBAC_PERMISSIONS.SOD_WRITE,
            steps: [
                'In COMPLETE ORDER, click the ONT (Router) Serial Number field and scan the device with the barcode scanner, or click the camera button beside the field, or type it. The phone button shows a QR code: scan it with your phone and scan the device on the phone; the serial is filled in on the computer and the phone page closes the scan.',
                'Read the line under the field: "Issued by SLT to <contractor>" or "In the <RTOM> store" is correct; "CPE register: ..." says what is wrong (not issued by SLT, another RTOM, with another contractor, already installed).',
                'On an upgrade where the customer keeps the device, choose Existing / Re-use: the serial must be the one already installed for that voice number.',
                'Do the same for each STB serial.',
                'Save the order. A correct SLT serial becomes Installed on the order and leaves the contractor stock; a device kept on an upgrade moves to the new order. If the order is later returned or disappears, the serial goes back to the contractor.',
            ],
            tips: [
                'Each RTOM has a switch (OFF, WARN, ENFORCE). Until SLT starts the CPE Locator in an RTOM the answer is shown but the order is saved anyway ("not blocked yet"), and the order is listed under "Completed orders without an SLT serial" on CPE Serials.',
                'When an RTOM enforces, an order cannot be saved with a serial that is not an SLT serial of that RTOM (in its store or with the order\'s contractor), and the ONT serial (and one STB serial per IPTV) is required; the message says which serial and why.',
            ],
            anchors: [{ file: ASSIST, text: 'Scan with the camera (QR code or barcode)' }, { file: ASSIST, text: 'Scan with your phone' },{ file: INPUT, text: 'SLT serial: ' }, { file: INPUT, text: 'not blocked yet' }],
        },
        {
            id: 'collected',
            title: 'Collected CPE: the handing over form to SLT (Area Coordinator or QC Officer)',
            summary: 'Record the old devices taken from customers on Confirm Completion, then make the Collected CPE Handing Over Form per contractor and month and mark the devices as handed over.',
            keywords: ['collected cpe', 'collect cpe', 'old device', 'faulty', 'replaced', 'upgrade', 'handing over', 'handover form', 'return to slt', 'not clear', 'baradenna'],
            page: '/service-orders/collected-cpe',
            requires: RBAC_PERMISSIONS.INVENTORY_CPE_RECEIVE,
            steps: [
                'On Confirm Completion, under Taken back from the customer, add each old device with + ONT, + STB or + Phone: its serial, Faulty or Working, the Model, and the PSTN number only if it differs from the order. If the serial label cannot be read, tick Serial not readable: it is printed NOT CLEAR on the form.',
                'Open Service Orders → Collected CPE. Choose the RTOM, the Contractor and the month the devices were collected; Show "Waiting to be handed over".',
                'Click Handing over form (Excel) or Print form: the form has the same columns as the SLT Collected CPE Handing Over Form (NOS, RTOM Area, FTTH TP Number, PSTN TP Number, CPE Model, CPE Serial Number, CPE Handed over Date) with the signature lines for the contractor and the OPMC staff member.',
                'When the contractor and the OPMC have signed and stamped it, tick the devices on the form (or Tick all), enter Handed over on and a Reference, and click Mark as handed over. The form gets a CCF number; serials in the CPE register become Returned to SLT.',
            ],
            tips: ['A device already on a form is never changed by saving the order again.', 'SLT may later issue a returned (repaired) serial again; it then starts a new cycle.'],
            anchors: [
                { file: COLLECTED, text: 'Handing over form (Excel)' }, { file: COLLECTED, text: 'Mark as handed over' }, { file: COLLECTED, text: 'Waiting to be handed over' },
                { file: 'src/components/modals/order-action/OrderSheetMode.tsx', text: 'Serial not readable' },
                { file: 'src/components/modals/order-action/OrderSheetMode.tsx', text: 'Taken back from the customer' },
            ],
        },
        {
            id: 'register',
            title: 'Find a serial and read its history',
            summary: 'Search the register by scanning or typing; open a serial to see every step it went through.',
            keywords: ['find serial', 'search', 'history', 'where is', 'register', 'status', 'who has', 'installed on'],
            page: '/service-orders/cpe-serials',
            requires: RBAC_PERMISSIONS.INVENTORY_CPE_READ,
            steps: [
                'Open Service Orders → CPE Serials. The buttons at the top count the serials by status (In store, With contractor, Installed, Recovered from customer, Faulty, Returned to SLT); click one to show only those.',
                'Scan or type a serial (or part of it) in Find a serial and press Enter. Choose an RTOM or a type to narrow the list.',
                'Click a serial to open its history: every receipt, issue note, order and person, with the date.',
            ],
            anchors: [{ file: PAGE, text: 'Find a serial' }, { file: PAGE, text: 'History' }],
        },
    ],
};
